import { createHmac } from "node:crypto";
import { z } from "zod";
import type { Coordinator } from "../coordinator";
import { CoordinatorError } from "../errors";
import { hitRule } from "../guard/log";
import { outboundGate, scanSlack } from "../guard/outbound";
import { safeEqual } from "../ids";
import { textValue } from "../text";

/** The Slack app's own credentials, stored with `kado slack connect`. */
export const SlackAppSettings = z.object({
  signingSecret: z.string(),
  clientId: z.string(),
  clientSecret: z.string(),
});
export type SlackAppSettings = z.infer<typeof SlackAppSettings>;

/** One workspace's install of the app: its bot token and who the bot is. */
export const SlackInstall = z.object({
  team: z.string(),
  teamName: z.string().optional(),
  botToken: z.string(),
  botUserId: z.string(),
  appId: z.string().optional(),
  installedAt: z.string(),
});
export type SlackInstall = z.infer<typeof SlackInstall>;

/** Every workspace's install, by team id, as the installs secret keeps them. */
export const SlackInstalls = z.record(z.string(), SlackInstall);

/**
 * Where a held post went, as Slack answered: its channel and timestamp,
 * so the notice can be replaced. Either may be missing from an answer.
 */
const HeldPostAnswer = z.object({
  ts: z.string().optional(),
  channel: z.string().optional(),
});

/** Bot tokens by workspace: Secrets Manager in the cloud, memory in specs. */
export interface SlackInstallStore {
  get(team: string): Promise<SlackInstall | undefined>;
  put(install: SlackInstall): Promise<void>;
}

/** What the app asks for when a workspace installs it. */
export const SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "channels:history",
  // Which workspace hosts a channel shared between two (Slack Connect).
  "channels:read",
  "groups:read",
  "chat:write",
  // Screenshots people share, so the agent can see them.
  "files:read",
  // QA reports' screenshots, uploaded into the thread.
  "files:write",
  "groups:history",
  "im:history",
  "im:read",
  "im:write",
  "users:read",
] as const;

/** The action id of the Cancel button on a status message. */
export const CANCEL_ACTION = "kado_cancel";

/** The "Add login" button on a QA report that needs one. */
export const ADD_LOGIN_ACTION = "kado_add_login";

/** The modal that button opens; its submission stores the login. */
export const ADD_LOGIN_VIEW = "kado_add_login";

/** Events the app subscribes to. */
export const SLACK_EVENTS = [
  "app_mention",
  "message.im",
  // Replies in threads, which answer a question Kado asked there.
  "message.channels",
  "message.groups",
  "app_home_opened",
] as const;

export class SlackError extends Error {
  public constructor(
    public readonly code: string,
    method: string,
  ) {
    super(`slack ${method}: ${code}`);
  }
}

/** Requests older than this are refused, so a captured one can't be replayed. */
const MAX_AGE_SECONDS = 5 * 60;

export const slackSignature = (
  secret: string,
  timestamp: string,
  body: string,
): string =>
  `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

/** Check Slack's signature over the raw body, and that it's recent. */
export const verifySlackSignature = (
  secret: string,
  headers: Record<string, string | undefined>,
  body: string,
  nowSeconds: number = Date.now() / 1000,
): void => {
  const timestamp = headers["x-slack-request-timestamp"];
  const signature = headers["x-slack-signature"];
  if (!timestamp || !signature) {
    throw new CoordinatorError("unauthorized", "missing Slack signature");
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > MAX_AGE_SECONDS) {
    throw new CoordinatorError("unauthorized", "stale Slack request");
  }
  if (!safeEqual(signature, slackSignature(secret, timestamp, body))) {
    throw new CoordinatorError("unauthorized", "bad Slack signature");
  }
};

/** The Web API, form-encoded, which every method accepts. */
export class SlackApi {
  public constructor(
    private readonly baseUrl: string = "https://slack.com/api",
  ) {}

  public async call<T = Record<string, unknown>>(
    method: string,
    token: string | undefined,
    args: Record<string, string | number | boolean | undefined>,
  ): Promise<T> {
    // The outbound scan: a post that looks like it carries a secret goes
    // with a notice and Allow and Deny in its place.
    const scan = scanSlack(method, args);
    if (scan.kind === "held") {
      const result = await this.call<T>(method, token, scan.args);
      const read = HeldPostAnswer.safeParse(result);
      const sent = read.success ? read.data : {};
      const channel = String(sent.channel ?? args.channel ?? "");
      const ts = String(sent.ts ?? args.ts ?? "");
      await outboundGate()?.held({
        id: scan.id,
        rule: hitRule(scan.hits),
        reason: scan.reason,
        what: scan.what,
        send: { kind: "slack", team: "", channel, ts, fields: scan.fields },
      });
      return result;
    }
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(args)) {
      if (value !== undefined) form.set(name, String(value));
    }
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: form.toString(),
    });
    if (!response.ok) {
      throw new SlackError(`http_${response.status}`, method);
    }
    const result = (await response.json()) as { ok: boolean; error?: string };
    if (!result.ok) throw new SlackError(result.error ?? "unknown", method);
    return result as T;
  }

  /**
   * Upload files into a thread as real files: ask Slack where to put each,
   * send the bytes there, then share them all in the thread at once.
   */
  public async uploadFiles(
    token: string,
    args: {
      readonly channel: string;
      readonly threadTs: string;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly title?: string;
        readonly body: Buffer;
      }>;
    },
  ): Promise<void> {
    if (!args.files.length) return;
    const uploaded: Array<{ id: string; title: string }> = [];
    for (const file of args.files) {
      const slot = await this.call<{ upload_url: string; file_id: string }>(
        "files.getUploadURLExternal",
        token,
        { filename: file.name, length: file.body.length },
      );
      const put = await fetch(slot.upload_url, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(file.body),
      });
      if (!put.ok) {
        throw new SlackError(`http_${put.status}`, "files upload");
      }
      uploaded.push({ id: slot.file_id, title: file.title ?? file.name });
    }
    await this.call("files.completeUploadExternal", token, {
      files: JSON.stringify(uploaded),
      channel_id: args.channel,
      thread_ts: args.threadTs,
    });
  }
}

/**
 * GitHub-flavoured markdown to Slack's mrkdwn, for lines shared with the
 * GitHub status comment: bold and links differ, code and quotes don't.
 */
export const mrkdwn = (
  text: string,
  /** The repository a bare `#12` is in; without one, only `owner/repo#12` links. */
  repository?: string,
  /** The workspace's repositories, so `repo#12` links when `repo` is one of them. */
  repositories?: ReadonlyArray<string>,
): string =>
  linkRefs(
    text
      .replace(/\*\*(.+?)\*\*/g, "*$1*")
      // Link text may hold brackets of its own, like "[Website] Fix it"; the
      // URL may already be wrapped in Slack's angle brackets.
      .replace(
        /\[((?:[^[\]]|\[[^\]]*\])+)\]\(<?(https?:[^)>\s]+)>?\)/g,
        (_m, label: string, url: string) =>
          `<${url}|${label.replace(/[|>]/g, "")}>`,
      ),
    repository,
    repositories,
  );

/** What linkRefs and unlinkedRefs leave alone: Slack links, URLs and code. */
const PROTECTED = /(<[^>\n]*>|```[\s\S]*?```|`[^`\n]*`|https?:\/\/\S+)/;

/**
 * Issue and PR references as links people can click: `owner/repo#12`
 * always, `repo#12` when `repo` is the name of exactly one of the
 * workspace's repositories, and a bare `#12` when the repository is known. GitHub sends an
 * issue link for a PR to the PR. Slack links, mentions, URLs and code are
 * left as they are.
 */
export const linkRefs = (
  text: string,
  repository?: string,
  repositories: ReadonlyArray<string> = [],
): string =>
  text
    .split(PROTECTED)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(
              /(^|[^\w/.@-])([A-Za-z0-9][\w.-]*\/[\w.-]+)#(\d+)\b/g,
              (_m, before: string, repo: string, number: string) =>
                `${before}<https://github.com/${repo}/issues/${number}|${repo}#${number}>`,
            )
            .replace(
              /(^|[^\w/.@&#|-])([A-Za-z0-9][\w.-]*)#(\d+)\b/g,
              (whole, before: string, name: string, number: string) => {
                const named = repositories.filter(
                  (r) =>
                    r.slice(r.indexOf("/") + 1).toLowerCase() ===
                    name.toLowerCase(),
                );
                return named.length === 1
                  ? `${before}<https://github.com/${named[0]}/issues/${number}|${named[0]}#${number}>`
                  : whole;
              },
            )
            .replace(
              /(^|[^\w/&#|-])#(\d+)\b/g,
              (whole, before: string, number: string) =>
                repository
                  ? `${before}<https://github.com/${repository}/issues/${number}|#${number}>`
                  : whole,
            ),
    )
    .join("");

/** A parenthetical that reads like an issue title: long, not a short status. */
const looksLikeTitle = (paren: string): boolean => {
  const inner = paren.trim().slice(1, -1).trim();
  return inner.length > 30 || inner.split(/\s+/).length >= 4;
};

/**
 * Check-in links read as `<url|repo#N>`: the owner prefix is dropped from a
 * GitHub issue or PR link's label, and so is a title-like parenthetical after
 * it. A label whose `#N` isn't the URL's number is left as written.
 */
export const shortenRefLabels = (text: string): string =>
  text.replace(
    /<(https:\/\/github\.com\/[^/|>\s]+\/([^/|>\s]+)\/(?:issues|pull)\/(\d+))\|([^|>\n]*#(\d+))>(\s*\([^()\n]*\))?/g,
    (
      whole,
      url: string,
      repo: string,
      number: string,
      label: string,
      labelNumber: string,
      paren?: string,
    ) =>
      labelNumber !== number || !/^(?:[\w.-]+\/)?(?:[\w.-]+)?#\d+$/.test(label)
        ? whole
        : `<${url}|${repo}#${number}>${paren && !looksLikeTitle(paren) ? paren : ""}`,
  );

/**
 * Issue and PR references still not links, outside code, URLs and Slack
 * links: `#12`, `repo#12` or `owner/repo#12`, as written.
 */
export const unlinkedRefs = (text: string): Array<string> => [
  ...new Set(
    text
      .split(PROTECTED)
      .filter((_part, i) => i % 2 === 0)
      .flatMap((part) =>
        [...part.matchAll(/(?<![\w&])([A-Za-z0-9][\w./-]*)?#(\d+)\b/g)].map(
          (m) => m[0],
        ),
      ),
  ),
];

/**
 * Conversations already asked to fix their references. In memory, so on
 * Lambda the "once" is per warm container, not per conversation.
 */
const askedAgain = new Set<string>();

/**
 * The references in `text` that are still plain text, the first time a
 * conversation (`key`) posts them: the caller refuses and asks for
 * `owner/repo#N`. The same conversation's next post goes out as it is.
 */
export const refsToFix = (key: string, text: string): Array<string> => {
  const refs = unlinkedRefs(text);
  if (!refs.length) {
    askedAgain.delete(key);
    return [];
  }
  if (askedAgain.delete(key)) return [];
  askedAgain.add(key);
  return refs;
};

/** Every repository Kado knows in the organizations a workspace directs. */
export const workspaceRepositories = async (
  coordinator: Coordinator,
  team: string,
): Promise<Array<string>> => {
  const owners = (await coordinator.getSlackWorkspace(team))?.owners ?? [];
  return [
    ...new Set(
      (
        await Promise.all(owners.map((o) => coordinator.repositoriesOf(o)))
      ).flat(),
    ),
  ];
};

/**
 * The repository a board's bare `#12`s are in: the one repository its
 * organization has, when it has exactly one.
 */
export const boardRepository = async (
  coordinator: Coordinator,
  board: string,
): Promise<string | undefined> => {
  const [owner] = board.split("/");
  const own = owner ? await coordinator.repositoriesOf(owner) : [];
  return own.length === 1 ? own[0] : undefined;
};

/**
 * Text posted after a run ends, so it can't go back to the model: linked as
 * far as the workspace's repositories allow, and the references that stayed
 * plain logged as `kado.unlinked_refs`.
 */
export const linkedAfterRun = async (
  coordinator: Coordinator,
  team: string,
  text: string,
  repository?: string,
  log: (line: Record<string, unknown>) => void = (line) =>
    console.log(JSON.stringify(line)),
  repositories?: ReadonlyArray<string>,
): Promise<string> => {
  const known =
    repositories ?? (await workspaceRepositories(coordinator, team));
  const linked = mrkdwn(text, repository, known);
  const refs = unlinkedRefs(linked);
  if (refs.length) log({ msg: "kado.unlinked_refs", team, refs });
  return linked;
};

/** The message a tool gives the model for references that aren't links. */
export const unlinkedMessage = (refs: ReadonlyArray<string>): string =>
  `Not posted: ${refs.join(", ")} can't be linked. Write each as owner/repo#N (a repository name alone can be misspelled or in more than one organization) and send the message again.`;

/** The repository a task's work is in, for linking its bare `#12`s. */
export const repositoryOf = (task: {
  readonly source: { readonly context?: Record<string, unknown> };
}): string | undefined => {
  const c = task.source.context ?? {};
  return c.owner && c.repo
    ? `${textValue.parse(c.owner)}/${textValue.parse(c.repo)}`
    : undefined;
};

/** A Slack user mention's id: `<@U123>` or `<@U123|Name>`. */
const SLACK_USER = /^[UW][A-Z0-9]+(\|[^>]*)?$/;

/**
 * GitHub logins written as Slack mentions, like `<@drake>`, which Slack
 * shows as typed. Lowercased.
 */
export const loginMentions = (text: string): Array<string> => [
  ...new Set(
    [...text.matchAll(/<@([^>]+)>/g)]
      .map((m) => m[1])
      .filter((inner) => !SLACK_USER.test(inner))
      .map((inner) => inner.replace(/^@/, "").toLowerCase()),
  ),
];

/**
 * A message the assistant wrote, ready for Slack: mrkdwn links and bold,
 * one bullet style, and a GitHub login in mention syntax swapped for the
 * person's Slack mention when Kado knows it, or the plain login.
 */
export const forSlack = (
  text: string,
  /** Lowercased GitHub login to Slack user id. */
  people: ReadonlyMap<string, string> = new Map(),
  /** For short references: the conversation's repository, the workspace's. */
  repos: {
    readonly repository?: string;
    readonly repositories?: ReadonlyArray<string>;
  } = {},
): string =>
  mrkdwn(text, repos.repository, repos.repositories)
    .replace(/<@([^>]+)>/g, (whole, inner: string) => {
      if (SLACK_USER.test(inner)) return whole;
      const login = inner.replace(/^@/, "");
      const user = people.get(login.toLowerCase());
      return user ? `<@${user}>` : login;
    })
    .replace(/^(\s*)[-*] /gm, "$1• ");

/**
 * The Slack app manifest for an installation: its request and redirect
 * URLs, the bot scopes and the events Kado needs. Paste it into the app's
 * App Manifest page.
 */
export const slackAppManifest = (args: {
  readonly name: string;
  readonly installationUrl: string;
}) => ({
  display_information: {
    name: args.name,
    description: "A coworker that turns requests into pull requests.",
  },
  features: {
    bot_user: { display_name: args.name, always_online: true },
    app_home: {
      home_tab_enabled: true,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    },
  },
  oauth_config: {
    redirect_urls: [`${args.installationUrl}/v1/oauth/slack`],
    scopes: { bot: [...SLACK_BOT_SCOPES] },
  },
  settings: {
    interactivity: {
      is_enabled: true,
      request_url: `${args.installationUrl}/v1/ingress/slack`,
    },
    event_subscriptions: {
      request_url: `${args.installationUrl}/v1/ingress/slack`,
      bot_events: [...SLACK_EVENTS],
    },
    org_deploy_enabled: false,
    socket_mode_enabled: false,
    token_rotation_enabled: false,
  },
});

/** The link a workspace follows to install the app. */
export const slackInstallUrl = (clientId: string) =>
  `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(clientId)}&scope=${SLACK_BOT_SCOPES.join(",")}`;
