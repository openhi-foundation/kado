import { z } from "zod";
import type { ChatModel } from "../assistant/model";

/** The model's ruling on a card: requires a single strict JSON object. */
const RulesReply = z
  .object({
    start: z.boolean(),
    reason: z.string().nullish(),
    say: z.string().nullish(),
    plan: z.boolean().nullish(),
  })
  .strict();

const FENCED_JSON = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i;

/**
 * Parse one JSON object from a model reply. Accepts raw JSON or a single
 * markdown code fence; rejects surrounding prose and multiple objects.
 */
const parseSingleJsonObject = (raw: string): unknown => {
  const trimmed = raw.trim();
  const fenced = FENCED_JSON.exec(trimmed);
  if (fenced) {
    if (fenced[1].includes("```")) {
      throw new Error("ambiguous fenced JSON");
    }
    return JSON.parse(fenced[1].trim());
  }
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new Error("reply is not a single JSON object");
  }
  return JSON.parse(trimmed);
};

/** A card Kado was asked to work on, and the boards it sits on. */
export interface CardCase {
  /** Why it's being looked at: just asked for, or a later check. */
  readonly event: "assigned" | "mentioned" | "recheck";
  /** owner/repo#number, its title and labels, and who asked. */
  readonly issue: {
    readonly ref: string;
    readonly title: string;
    readonly labels: ReadonlyArray<string>;
    /** Its issue type, when its organization has them. */
    readonly type?: string;
    readonly requestedBy?: string;
  };
  readonly boards: ReadonlyArray<{
    readonly name: string;
    /** The card's column there, when it has one. */
    readonly column?: string;
    readonly ready: ReadonlyArray<string>;
    readonly rules: string;
  }>;
}

/** What the rules say: start now, or hold with a sentence saying why. */
export type CardCall =
  | {
      readonly start: true;
      readonly reason: string;
      /** The rules ask for an approved plan before any building. */
      readonly plan?: boolean;
    }
  | { readonly start: false; readonly reason: string; readonly say: string };

const SYSTEM = [
  "You apply a team's rules for their project board. Kado, a coding agent, was asked to work on a card; decide whether it starts now or holds the card until later.",
  "Follow the board's rules as written. Where they don't cover the case, start only when the card is in one of the board's ready columns, or anywhere when it has none.",
  "Kado's own limits (one piece of work per issue, room in its working column) are checked separately; don't guess at them.",
  "When the rules say a card needs an approved plan first (by label, column, issue type or size), set plan to true; it starts, but writes a plan for a person to approve before building.",
  'Reply with JSON only: {"start": true | false, "plan": true | false, "reason": "<why, briefly>", "say": "<when holding: one plain sentence for the issue saying what it waits for, such as \\"I\'ll start when it moves to Icebox.\\">"}.',
].join("\n");

const describe = (c: CardCase) =>
  [
    `Event: ${c.event}`,
    `Issue: ${c.issue.ref}: ${c.issue.title}`,
    `Labels: ${c.issue.labels.join(", ") || "none"}`,
    `Issue type: ${c.issue.type ?? "none"}`,
    ...(c.issue.requestedBy ? [`Asked by: @${c.issue.requestedBy}`] : []),
    ...c.boards.flatMap((b) => [
      "",
      `Board: ${b.name}`,
      `Card's column: ${b.column ?? "none"}`,
      `Ready columns: ${b.ready.join(", ") || "none"}`,
      `Rules: ${b.rules.trim() || "(none)"}`,
    ]),
  ].join("\n");

/** Structured outcome of evaluating a board's plain-text rules. */
export type CardRulesResult =
  | { readonly ok: true; readonly call: CardCall }
  | { readonly ok: false; readonly error: string };

/**
 * Ask a small model what a board's rules say about starting a card.
 * Distinguishes a validated ruling from evaluation failures so callers can
 * fail closed instead of silently bypassing configured rules.
 */
export const evaluateRules = async (
  model: ChatModel | undefined,
  c: CardCase,
): Promise<CardRulesResult> => {
  if (!model) return { ok: false, error: "no_model" };
  try {
    const reply = await model.converse({
      system: SYSTEM,
      messages: [{ role: "user", content: [{ text: describe(c) }] }],
      tools: [],
    });
    const raw = reply.message.content
      .flatMap((b) => ("text" in b ? [b.text] : []))
      .join("");
    const json = RulesReply.parse(parseSingleJsonObject(raw));
    const reason = (json.reason ?? "").slice(0, 300);
    if (json.start) {
      return {
        ok: true,
        call: {
          start: true,
          reason,
          ...(json.plan === true ? { plan: true } : {}),
        },
      };
    }
    const say = (json.say ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    return {
      ok: true,
      call: {
        start: false,
        reason,
        say: say || "The board's rules say to wait, so I'm holding this.",
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};
