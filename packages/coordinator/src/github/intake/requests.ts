import { KNOWN_AGENTS } from "../../roles";

export const AGENT_NAMES = KNOWN_AGENTS;

/**
 * Whether GitHub says an author is on the team: the owner, a member or a
 * collaborator. Anyone else (a contributor, a first-timer, nobody) could
 * be anyone. Unknown counts as the team, as before GitHub said.
 */
export const teamAuthor = (association: string | undefined): boolean =>
  !association || /^(OWNER|MEMBER|COLLABORATOR)$/i.test(association);

/**
 * Pick an agent from "with codex" in the triggering text or a `kado:codex`
 * label; otherwise the coordinator chooses.
 */
export const requestedAgent = (
  text: string,
  labels: ReadonlyArray<string> = [],
): string | undefined => {
  const fromLabel = labels
    .map((l) => /^kado:(\w+)$/i.exec(l)?.[1]?.toLowerCase())
    .find((a) => a && AGENT_NAMES.some((name) => name === a));

  if (fromLabel) {
    return fromLabel;
  }

  const match = new RegExp(`\\bwith (${AGENT_NAMES.join("|")})\\b`, "i").exec(
    text,
  );

  return match?.[1]?.toLowerCase();
};

function escapeLogin(login: string) {
  return login.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const withoutMention = (body: string, login: string) =>
  body.replaceAll(new RegExp(`@${escapeLogin(login)}\\b`, "gi"), "");

export const mentions = (body: string, login: string) =>
  new RegExp(`(^|[^\\w-])@${escapeLogin(login)}\\b`, "i").test(body);

/** The role a comment asks to re-run as ("@kado re-run as qa", "@kado run this as architect"), if any. */
export const rerunRole = (body: string, login: string): string | undefined =>
  withoutMention(body, login)
    .trim()
    .match(
      /^(?:please\s+)?(?:re-?run|run|re-?start|re-?route|switch)(?:\s+(?:this|it|the\s+card))?\s+(?:as|to|with)\s+(?:an?\s+|the\s+)?`?([a-z][\w-]*)`?(?:\s+please)?[.!]*$/i,
    )?.[1]
    ?.toLowerCase();

/** Whether a comment starts by addressing someone else (not Kado). */
export const addressesOtherUser = (body: string, login: string): boolean =>
  !mentions(body, login) && /^\s*@[\w-]+/.test(body);
