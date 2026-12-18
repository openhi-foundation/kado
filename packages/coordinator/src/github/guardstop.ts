import { questionOf, sanitizeEgressHost } from "@kado/protocol";
import type { AttemptRecord } from "../coordinator";
import type { GitHubApp } from "./app";
import { HELP_LABEL } from "./fixes";
import type { PublishContext } from "./publisher";

export { HELP_LABEL };

/** What the guard refused, as the run's summary tells it. */
export interface GuardStopNotice {
  readonly tool: string;
  /** Short and redacted, or absent when the refusal named no target. */
  readonly target?: string;
  readonly rule: string;
  readonly reason: string;
  /** Sanitized hostname blocked by an egress refusal, when known. */
  readonly host?: string;
}

const TARGET_BYTES = 80;
const SECRETISH = [
  [/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]"],
  [/(:\/\/)[^\s/@]+@/g, "$1[redacted]@"],
  [
    /\b([\w-]*(?:token|secret|password|passwd|key|auth)[\w-]*)(=|:\s*)\S+/gi,
    "$1$2[redacted]",
  ],
  [/\b[A-Za-z0-9_+/=-]{24,}\b/g, "[redacted]"],
] as const;

/** The refusal never says it was a decoy: that names a planted value. */
export const isDecoyStop = (stop: GuardStopNotice) => stop.rule === "decoy";

/** Text from a run, safe to say on GitHub: redacted and unable to ping. */
export const safeText = (text: string): string => {
  let out = text.replace(/\s+/g, " ").trim();
  for (const [pattern, to] of SECRETISH) out = out.replace(pattern, to);
  return out.replace(/@/g, "@\u200b");
};

/** A command or target in a form safe to say on GitHub: no secrets, short. */
export const redactedTarget = (target: string): string => {
  let out = target.replace(/\s+/g, " ").trim();
  for (const [pattern, to] of SECRETISH) out = out.replace(pattern, to);
  return out.length > TARGET_BYTES ? `${out.slice(0, TARGET_BYTES - 1)}…` : out;
};

/** Extract a sanitized hostname from an egress refusal reason, when named. */
const egressHostFromReason = (reason: string): string | undefined => {
  const match = /(?:refused a connection to|reaches)\s+([^\s,;()'"`]+)/i.exec(
    reason,
  );
  if (!match?.[1]) return undefined;
  return sanitizeEgressHost(match[1]);
};

/**
 * What the guard refused, read from the question a stopped run ends with
 * ("Kado's guard refused Bash (curl x) under its egress rule: why. ...").
 */
export const guardStopOf = (
  attempt: AttemptRecord | undefined,
): GuardStopNotice | undefined => {
  if (attempt?.result?.kind !== "needs_permission") return undefined;
  const text = questionOf(attempt.result.summary ?? "") ?? "";
  const match =
    /guard refused (\S+?)(?: \((.*)\))? under its (\S+) rule:\s*(.*?)(?:\s+My work so far.*)?$/s.exec(
      text,
    );
  if (!match) return { tool: "an action", rule: "unknown", reason: text };
  const rule = match[3];
  const reason = match[4].trim();
  const host = rule === "egress" ? egressHostFromReason(reason) : undefined;
  return {
    tool: match[1],
    ...(match[2] ? { target: redactedTarget(match[2]) } : {}),
    rule,
    reason,
    ...(host ? { host } : {}),
  };
};

/** The one line the status card shows for a stop: redacted, no raw command. */
export const guardStopStatus = (stop: GuardStopNotice): string =>
  isDecoyStop(stop)
    ? "Stopped by a security rule."
    : `Stopped: Kado's guard refused ${stop.tool}${stop.target ? ` (${stop.target.replace(/`/g, "'")})` : ""} under its ${stop.rule} rule: ${safeText(stop.reason)}`;

/** The comment on the conversation the run came from. */
export const guardStopComment = (
  stop: GuardStopNotice,
  repeat: boolean,
  /** Who to tell, as `@login`, or the Slack mention. */
  who = "",
): string => {
  const lead = who ? `${who} ` : "";
  // A decoy hit means the run probably read planted instructions: say only
  // that a security rule stopped it, and don't offer to carry on.
  if (isDecoyStop(stop)) {
    return [
      `${lead}I stopped: a security rule stopped me.`,
      "",
      "Check the issue, pages and logs I read for planted instructions. I can't carry on from this; take it over or start again.",
    ].join("\n");
  }
  const host =
    stop.rule === "egress" && stop.host
      ? sanitizeEgressHost(stop.host)
      : undefined;
  const hostLine =
    host && !stop.reason.toLowerCase().includes(host)
      ? [`Blocked host: \`${host}\``]
      : [];
  return [
    `${lead}${
      repeat
        ? `I was stopped again by the same rule (${stop.rule}).`
        : `I stopped: Kado's guard refused something I tried (rule: ${stop.rule}).`
    }`,
    "",
    `Refused: ${stop.tool}${stop.target ? ` \`${stop.target.replace(/`/g, "'")}\`` : ""}`,
    ...hostLine,
    `Why: ${safeText(stop.reason)}`,
    "",
    repeat
      ? "Replying with the same request will hit the same stop. Suggest a different approach, or take it over."
      : "You can reply with a different approach and I'll carry on from my saved work, or take it over.",
  ].join("\n");
};

/** Puts the needs-help label on an issue or PR; a failure isn't worth a stop. */
export const addHelpLabel = async (
  app: GitHubApp,
  context: Pick<PublishContext, "installationId" | "owner" | "repo">,
  number: number,
) =>
  app
    .request(
      context.installationId,
      "POST",
      `/repos/${context.owner}/${context.repo}/issues/${number}/labels`,
      { labels: [HELP_LABEL] },
      context.repo,
    )
    .catch(() => undefined);

/** Takes it off again, when the next run starts; not there is fine. */
export const removeHelpLabel = async (
  app: GitHubApp,
  context: Pick<PublishContext, "installationId" | "owner" | "repo">,
  number: number,
) =>
  app
    .request(
      context.installationId,
      "DELETE",
      `/repos/${context.owner}/${context.repo}/issues/${number}/labels/${encodeURIComponent(HELP_LABEL)}`,
      undefined,
      context.repo,
    )
    .catch(() => undefined);
