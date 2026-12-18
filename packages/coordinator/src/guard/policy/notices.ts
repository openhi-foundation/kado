import { describeHits } from "@kado/protocol";
import type { OutboundHit } from "@kado/protocol";
import type { PendingHold } from "./held-events";

/** How long a held action waits for a person before it's dropped. */
export const HOLD_MS = 30 * 60_000;

/** Keeps what the scan held. HeldActions is the real one. */
export interface OutboundGate {
  /** The Kado account's login on GitHub, for the notice's command. */
  readonly githubLogin?: string;
  held(record: PendingHold): Promise<void>;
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

/** The answer a person gives on GitHub, `@kado allow hld_...`. */
export const HELD_COMMAND = /^\s*(allow|deny)\s+(hld_[\w-]+)\s*$/i;

/** The notice posted in place of something held, on GitHub. */
export const githubNotice = (
  ...[id, what, reason, login = gate?.githubLogin ?? "kado"]: [
    id: string,
    what: string,
    reason: string,
    login?: string,
  ]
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
