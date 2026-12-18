import { z } from "zod";
import { scanOutbound } from "@kado/protocol";
import type { OutboundHit } from "@kado/protocol";
import type { GitHubApp } from "../github/app";
import type { SlackApi } from "../slack/api";
import { newId } from "../ids";
import { outboundIsAllowed, runSecrets } from "./policy/allowance";
import {
  githubNotice,
  heldReason,
  slackNotice,
  outboundGate,
} from "./policy/notices";
import { proseOf, githubWhat, noticeBody } from "./policy/github-post";
import { scanPublish } from "./policy/publish";
import { textParts } from "./policy/fields";
import type { Fields } from "./policy/fields";

export {
  outboundIsAllowed,
  githubNotice,
  heldReason,
  slackNotice,
  outboundGate,
};

export { githubWhereOf, githubResend } from "./policy/github-post";

export {
  withRunSecrets,
  withOutboundAllowed,
  withOutboundAllowedFor,
  outboundAllowScope,
  heldFingerprint,
  OutboundHeld,
} from "./policy/allowance";

export {
  HOLD_MS,
  HELD_COMMAND,
  ALLOW_HELD,
  DENY_HELD,
  setOutboundGate,
} from "./policy/notices";

export type { OutboundGate } from "./policy/notices";
/**
 * The outbound scan on everything Kado sends to GitHub and Slack, at the
 * one place each sends: GitHubApp.request and SlackApi.call. A post that
 * looks like it carries a secret goes out with a notice in its place, and
 * the original waits for a person to allow or deny it. A committed file
 * can't be swapped for a notice, so a publish that carries one stops with
 * OutboundHeld, and its delivery asks instead.
 */

const PROSE_PATH =
  /^\/repos\/[^/]+\/[^/]+\/(issues|pulls|releases)(\/|$)|\/comments(\/|$)|\/reviews(\/|$)/;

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

type RequestBody = Parameters<GitHubApp["request"]>[3];

// Arrays are objects too; a write still needs its path and branch checked.
const hasFields = (body: RequestBody): body is Fields =>
  z.util.isObject(body) || Array.isArray(body);

const scanEnabled = () => outboundGate() && !outboundIsAllowed();

/**
 * Scan a GitHub write before it's sent. A post with a hit comes back with
 * the notice in its place; a file with one throws OutboundHeld.
 */
export const scanGitHub = (
  method: string,
  path: string,
  body: RequestBody,
): GitHubScan => {
  if (!scanEnabled() || method === "GET" || !hasFields(body)) {
    return { kind: "clear" };
  }

  const bare = path.split("?")[0];

  if (scanPublish(bare, method, body)) {
    return { kind: "clear" };
  }

  return scanPost(method, bare, body);
};

const scanPost = (method: string, bare: string, fields: Fields): GitHubScan => {
  if (!PROSE_PATH.test(bare)) {
    return { kind: "clear" };
  }

  const hits = scanOutbound(proseOf(fields), {
    where: "prose",
    secrets: runSecrets.getStore(),
  });

  if (!hits.length) {
    return { kind: "clear" };
  }

  const id = newId("hld");
  const what = githubWhat(method, bare);
  const notice = githubNotice(id, what, heldReason(hits));

  const kept = Object.fromEntries(
    ["title", "body", "comments"].flatMap((name) =>
      name in fields ? [[name, fields[name]]] : [],
    ),
  );

  return {
    kind: "held",
    id,
    hits,
    what,
    // A title keeps its place, without what was held in it.
    body: noticeBody(
      fields,
      notice,
      `${what === "new issue" ? "Held issue" : "Held"} (${id})`,
    ),
    fields: kept,
  };
};

type SlackArgs = Parameters<SlackApi["call"]>[2];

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
      readonly args: SlackArgs;
      readonly fields: Fields;
    };

/** Scan a Slack post before it's sent; a hit comes back with the notice. */
export const scanSlack = (method: string, args: SlackArgs): SlackScan => {
  if (!scanEnabled() || !SLACK_POSTS.has(method)) {
    return { kind: "clear" };
  }

  const text = textParts([args.text, args.blocks]).join("\n");
  const hits = scanOutbound(text, { where: "prose" });

  if (!hits.length) {
    return { kind: "clear" };
  }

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
      ...(args.blocks !== undefined && { blocks: args.blocks }),
    },
  };
};
