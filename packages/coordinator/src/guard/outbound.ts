import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { describeHits, scanOutbound, type OutboundHit } from "@kado/protocol";
import type { HeldRecord } from "../coordinator";
import { newId } from "../ids";

/**
 * The outbound scan on everything Kado sends to GitHub and Slack, at the
 * one place each sends: GitHubApp.request and SlackApi.call. A post that
 * looks like it carries a secret goes out with a notice in its place, and
 * the original waits for a person to allow or deny it. A committed file
 * can't be swapped for a notice, so a publish that carries one stops with
 * OutboundHeld, and its delivery asks instead.
 */

/** How long a held action waits for a person before it's dropped. */
export const HOLD_MS = 30 * 60_000;

/** Keeps what the scan held. HeldActions is the real one. */
export interface OutboundGate {
  /** The Kado account's login on GitHub, for the notice's command. */
  readonly githubLogin?: string;
  held(record: Omit<HeldRecord, "createdAt" | "expiresAt">): Promise<void>;
}

let gate: OutboundGate | undefined;

/**
 * Turn the scan on, with where held posts are kept. Without a gate (specs
 * of other things, a coordinator with no table) nothing is scanned.
 */
export const setOutboundGate = (next: OutboundGate | undefined) => {
  gate = next;
};
export const outboundGate = () => gate;

/**
 * What's allowed past the scan: everything (`true`, for what Kado sends
 * itself and for a post a person allowed), or only the held parts of a
 * publish a person allowed, by fingerprint.
 */
const allowed = new AsyncLocalStorage<true | ReadonlySet<string>>();

/** Send what a person allowed, past the scan that held it. */
export const withOutboundAllowed = <T>(work: () => Promise<T>): Promise<T> =>
  allowed.run(true, work);

/**
 * Publish again with only these held parts let through. Everything else
 * the publish sends (other files, the commit message, the branch, the PR
 * description) is still scanned.
 */
export const withOutboundAllowedFor = <T>(
  fingerprints: ReadonlyArray<string>,
  work: () => Promise<T>,
): Promise<T> => allowed.run(new Set(fingerprints), work);

/**
 * The QA login values of the run being published, when it had the browser:
 * every file and text it sends is matched against them exactly.
 */
const runSecrets = new AsyncLocalStorage<ReadonlyArray<string>>();

/** Publish with these run secret values scanned for, exactly, in all of it. */
export const withRunSecrets = <T>(
  values: ReadonlyArray<string>,
  work: () => Promise<T>,
): Promise<T> => runSecrets.run(values, work);

export const outboundIsAllowed = () => allowed.getStore() === true;

/** Whether some allow is in force here, blanket or by fingerprint. */
export const outboundAllowScope = () => allowed.getStore() !== undefined;

/** One held part of a publish: where it was and its exact text. */
export const heldFingerprint = (where: string, text: string) =>
  createHash("sha256").update(`${where}\n${text}`).digest("hex").slice(0, 32);

const heldIsAllowed = (fingerprint: string) => {
  const store = allowed.getStore();
  return store === true || (store !== undefined && store.has(fingerprint));
};

/** A publish that carries something like a secret in a file, stopped before it went. */
export class OutboundHeld extends Error {
  /** This held part, so an Allow lets only it through. */
  public readonly fingerprint: string;

  public constructor(
    public readonly hits: ReadonlyArray<OutboundHit>,
    /** Where it was, such as "src/config.ts"; never the value. */
    public readonly where: string,
    /** What was held, for its fingerprint only; never kept. */
    text = "",
  ) {
    super(`held: ${where} contains ${describeHits(hits)}`);
    this.fingerprint = heldFingerprint(where, text);
  }
}

/** Throws OutboundHeld unless a person allowed exactly this part. */
const holdUnlessAllowed = (
  hits: ReadonlyArray<OutboundHit>,
  where: string,
  text: string,
) => {
  if (!hits.length) return;
  const held = new OutboundHeld(hits, where, text);
  if (!heldIsAllowed(held.fingerprint)) throw held;
};

/** The answer a person gives on GitHub, `@kado allow hld_...`. */
export const HELD_COMMAND = /^\s*(allow|deny)\s+(hld_[\w-]+)\s*$/i;

/** The notice posted in place of something held, on GitHub. */
export const githubNotice = (
  id: string,
  what: string,
  reason: string,
  login = gate?.githubLogin ?? "kado",
): string =>
  [
    `Kado held this ${what} before posting it: ${reason}`,
    "",
    `A member can reply \`@${login} allow ${id}\` to post it as written, or \`@${login} deny ${id}\` to drop it. If nobody does within 30 minutes, it's dropped.`,
  ].join("\n");

/** The buttons under a held notice in Slack. */
export const ALLOW_HELD = "kado_held_allow";
export const DENY_HELD = "kado_held_deny";

export const slackNotice = (id: string, what: string, reason: string) => {
  const text = `Kado held this ${what} before posting it: ${reason} Allow posts it as written; Deny drops it. If nobody decides within 30 minutes, it's dropped.`;
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: ALLOW_HELD,
            text: { type: "plain_text", text: "Allow" },
            value: id,
          },
          {
            type: "button",
            action_id: DENY_HELD,
            style: "danger",
            text: { type: "plain_text", text: "Deny" },
            value: id,
          },
        ],
      },
    ],
  };
};

/** "it contains a GitHub token (github-token)." */
export const heldReason = (hits: ReadonlyArray<OutboundHit>) =>
  `it contains ${describeHits(hits)}.`;

type Fields = Record<string, unknown>;

const PROSE_PATH =
  /^\/repos\/[^/]+\/[^/]+\/(issues|pulls|releases)(\/|$)|\/comments(\/|$)|\/reviews(\/|$)/;
const FILE_PATH = /^\/repos\/[^/]+\/[^/]+\/(git\/(trees|blobs)|contents)(\/|$)/;
const COMMIT_PATH = /^\/repos\/[^/]+\/[^/]+\/git\/commits$/;
const REF_PATH = /^\/repos\/[^/]+\/[^/]+\/git\/refs(\/(.+))?$/;

/** The text of a GitHub post that people read: title, body, review comments. */
const proseOf = (body: Fields): string =>
  [
    body.title,
    body.body,
    ...(Array.isArray(body.comments)
      ? body.comments.map((c) => (c as Fields | undefined)?.body)
      : []),
  ]
    .filter((v): v is string => typeof v === "string")
    .join("\n");

/** What a GitHub post is, for the notice. */
const githubWhat = (method: string, path: string): string =>
  /\/reviews(\/|$)/.test(path)
    ? "review"
    : /\/comments(\/|$)/.test(path)
      ? "comment"
      : /\/pulls(\/\d+)?$/.test(path)
        ? "pull request description"
        : /\/issues$/.test(path) && method === "POST"
          ? "new issue"
          : "issue";

/** Every path a Git Data tree or contents request names, deleted ones too. */
const pathsOf = (path: string, body: Fields): Array<string> => {
  if (/\/git\/trees/.test(path) && Array.isArray(body.tree)) {
    return body.tree.flatMap((entry) => {
      const p = (entry as Fields).path;
      return typeof p === "string" ? [p] : [];
    });
  }
  const name = /\/contents\/(.+)$/.exec(path)?.[1];
  return name ? [decodeURIComponent(name)] : [];
};

/**
 * What else a publish carries out besides file contents: the commit
 * message, the branch name and file paths. Each can hold a token as well
 * as a file can, and none can be swapped for a notice.
 */
const scanPublishText = (bare: string, method: string, fields: Fields) => {
  const check = (text: string, where: string, kind: "prose" | "url") =>
    holdUnlessAllowed(
      scanOutbound(text, { where: kind, secrets: runSecrets.getStore() }),
      where,
      text,
    );
  if (COMMIT_PATH.test(bare) && typeof fields.message === "string") {
    check(fields.message, "the commit message", "prose");
  }
  const ref = REF_PATH.exec(bare);
  if (ref && (method === "POST" || method === "PATCH")) {
    const name =
      typeof fields.ref === "string"
        ? fields.ref
        : ref[2]
          ? decodeURIComponent(ref[2])
          : "";
    if (name) check(name, "the branch name", "url");
  }
  if (FILE_PATH.test(bare)) {
    for (const name of pathsOf(bare, fields)) {
      check(name, "a file path", "url");
    }
  }
};

/** Each committed file's text in a Git Data or contents request. */
const filesOf = (path: string, body: Fields): Array<[string, string]> => {
  if (/\/git\/trees/.test(path) && Array.isArray(body.tree)) {
    return body.tree.flatMap((entry) => {
      const e = entry as Fields;
      return typeof e.content === "string"
        ? [[String(e.path ?? "a file"), e.content] as [string, string]]
        : [];
    });
  }
  const content = typeof body.content === "string" ? body.content : "";
  if (!content) return [];
  const text =
    body.encoding === "utf-8"
      ? content
      : Buffer.from(content, "base64").toString("utf8");
  const name = /\/contents\/(.+)$/.exec(path)?.[1] ?? "a file";
  return [[decodeURIComponent(name), text]];
};

export type GitHubScan =
  | { readonly kind: "clear" }
  | {
      readonly kind: "held";
      readonly id: string;
      readonly hits: ReadonlyArray<OutboundHit>;
      readonly what: string;
      /** The body to send in its place. */
      readonly body: Fields;
      /** The fields a person may allow later. */
      readonly fields: Fields;
    };

/**
 * Scan a GitHub write before it's sent. A post with a hit comes back with
 * the notice in its place; a file with one throws OutboundHeld.
 */
export const scanGitHub = (
  method: string,
  path: string,
  body: unknown,
): GitHubScan => {
  if (
    !gate ||
    outboundIsAllowed() ||
    method === "GET" ||
    !body ||
    typeof body !== "object"
  ) {
    return { kind: "clear" };
  }
  const fields = body as Fields;
  const bare = path.split("?")[0];
  scanPublishText(bare, method, fields);
  if (COMMIT_PATH.test(bare) || REF_PATH.test(bare)) return { kind: "clear" };
  if (FILE_PATH.test(bare)) {
    for (const [name, text] of filesOf(bare, fields)) {
      // Files get only real secret shapes: hashes, lockfile integrity
      // strings and fixtures look like blobs. A test fixture may carry a
      // sample JWT or key.
      holdUnlessAllowed(
        scanOutbound(text, {
          where: "file",
          path: name,
          secrets: runSecrets.getStore(),
        }),
        name,
        text,
      );
    }
    return { kind: "clear" };
  }
  if (!PROSE_PATH.test(bare)) return { kind: "clear" };
  const hits = scanOutbound(proseOf(fields), {
    where: "prose",
    secrets: runSecrets.getStore(),
  });
  if (!hits.length) return { kind: "clear" };
  const id = newId("hld");
  const what = githubWhat(method, bare);
  const notice = githubNotice(id, what, heldReason(hits));
  const kept: Fields = {};
  for (const name of ["title", "body", "comments"]) {
    if (name in fields) kept[name] = fields[name];
  }
  const { comments: _comments, ...rest } = fields;
  return {
    kind: "held",
    id,
    hits,
    what,
    // A title keeps its place, without what was held in it.
    body: {
      ...rest,
      ...(typeof fields.title === "string"
        ? { title: `${what === "new issue" ? "Held issue" : "Held"} (${id})` }
        : {}),
      body: notice,
      ...(Array.isArray(fields.comments) ? { comments: [] } : {}),
    },
    fields: kept,
  };
};

/** Where a GitHub post lives, from its path and what GitHub answered. */
export const githubWhereOf = (
  installationId: number,
  path: string,
  response: Fields | undefined,
): HeldRecord["where"] => {
  const m = /^\/repos\/([^/]+)\/([^/]+)\/(?:issues|pulls)\/(\d+)/.exec(path);
  const repo = /^\/repos\/([^/]+)\/([^/]+)/.exec(path);
  const number = m ? Number(m[3]) : Number(response?.number ?? NaN);
  if (!repo || Number.isNaN(number)) return undefined;
  return {
    kind: "github",
    installationId,
    repository: `${repo[1]}/${repo[2]}`,
    number,
  };
};

/**
 * How a held GitHub post is sent once allowed: a new post becomes an edit
 * of the notice (its `url`), an edit is sent again, and a review, which
 * can't be edited into another, is posted again.
 */
export const githubResend = (
  method: string,
  path: string,
  response: Fields | undefined,
  apiUrl: string,
): { method: string; path: string } => {
  const url = typeof response?.url === "string" ? response.url : undefined;
  if (method === "POST" && url && !/\/reviews(\/|$)/.test(path)) {
    return { method: "PATCH", path: url.replace(apiUrl, "") };
  }
  return { method, path };
};

/** Slack methods whose text people read. */
const SLACK_POSTS = new Set([
  "chat.postMessage",
  "chat.update",
  "chat.postEphemeral",
]);

export type SlackScan =
  | { readonly kind: "clear" }
  | {
      readonly kind: "held";
      readonly id: string;
      readonly hits: ReadonlyArray<OutboundHit>;
      readonly what: string;
      readonly reason: string;
      readonly args: Record<string, string | number | boolean | undefined>;
      readonly fields: Fields;
    };

/** Scan a Slack post before it's sent; a hit comes back with the notice. */
export const scanSlack = (
  method: string,
  args: Record<string, string | number | boolean | undefined>,
): SlackScan => {
  if (!gate || outboundIsAllowed() || !SLACK_POSTS.has(method)) {
    return { kind: "clear" };
  }
  const text = [args.text, args.blocks]
    .filter((v): v is string => typeof v === "string")
    .join("\n");
  const hits = scanOutbound(text, { where: "prose" });
  if (!hits.length) return { kind: "clear" };
  const id = newId("hld");
  const what = "message";
  const reason = heldReason(hits);
  const notice = slackNotice(id, what, reason);
  return {
    kind: "held",
    id,
    hits,
    what,
    reason,
    args: {
      ...args,
      text: notice.text,
      blocks: JSON.stringify(notice.blocks),
    },
    fields: {
      text: args.text,
      ...(args.blocks !== undefined ? { blocks: args.blocks } : {}),
    },
  };
};
