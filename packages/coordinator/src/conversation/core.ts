import { parseOutcome } from "../workflows/cards";
import type { ConversationTurn } from "./turn";

/** Asking Kado to stop, once its mention is taken out. */
export const CANCEL =
  /^\s*(cancel|stop)(\s+(that|this|it|the work))?\s*[.!]?\s*$/i;

export type Addressing = "kado" | "maybe" | "none";

/** Who a message is for, the same way on every surface. */
export const addressing = (turn: ConversationTurn): Addressing => {
  if (turn.action) return "kado";
  if (turn.mentionsKado || turn.direct) return "kado";
  return turn.followed ? "maybe" : "none";
};

export type DecisionResult =
  | { readonly outcome: "recorded" }
  | { readonly outcome: "none" }
  | { readonly outcome: "foreign" }
  | { readonly outcome: "failed" }
  | { readonly outcome: "stale" }
  | { readonly outcome: "forbidden" }
  | { readonly outcome: "unknown"; readonly outcomes: ReadonlyArray<string> }
  | {
      readonly outcome: "unauthorized";
      readonly people: ReadonlyArray<string>;
    };

export interface CoreDeps {
  readonly proposals?: {
    apply(id: string): Promise<{ readonly result: string } | undefined>;
    discard(id: string): Promise<boolean>;
  };
  /** Workflow runs waiting at a decision. */
  readonly decisions?: {
    /** The outcomes the conversation's run waits for; empty when none. */
    pending(): Promise<ReadonlyArray<string>>;
    decide(
      outcome: string,
      feedback: string | undefined,
      key: string | undefined,
    ): Promise<DecisionResult>;
  };
  readonly control?: {
    /** Stop what is running here, if this person may. */
    cancel(): Promise<"stopped" | "nothing" | "forbidden">;
  };
}

export type TurnResult =
  | { readonly kind: "ignored" }
  | { readonly kind: "refused"; readonly text: string }
  | {
      readonly kind: "applied" | "rejected" | "decided" | "canceled";
      readonly text: string;
    }
  /** Nothing in the core's remit: the surface carries on with the assistant. */
  | { readonly kind: "conversation" };

const listed = (items: ReadonlyArray<string>) =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;

const said = (result: DecisionResult, outcome: string): TurnResult => {
  switch (result.outcome) {
    case "recorded":
      return { kind: "decided", text: `Recorded "${outcome}". Carrying on.` };
    case "none":
      return {
        kind: "refused",
        text: "Nothing here is waiting for a decision.",
      };
    case "foreign":
      return { kind: "refused", text: "That decision isn't one for this org." };
    case "failed":
      return { kind: "refused", text: "That decision couldn't be recorded." };
    case "unknown":
      return {
        kind: "refused",
        text: `Say one of ${listed(result.outcomes)}.`,
      };
    case "stale":
      return {
        kind: "refused",
        text: "That was said before the decision was asked for, so I'm leaving it. Say it again if you mean it.",
      };
    case "forbidden":
      return {
        kind: "refused",
        text: "You aren't one of the people who can decide this one.",
      };
    case "unauthorized":
      return {
        kind: "refused",
        text: result.people.length
          ? `Only ${listed(result.people.map((p) => `@${p}`))} can decide this one.`
          : "Only members can decide this one.",
      };
  }
};

/**
 * Approvals, option picks, workflow outcomes and run-control commands for
 * one turn. Nothing here knows which surface it came from.
 */
export const handleTurn = async (
  turn: ConversationTurn,
  deps: CoreDeps,
): Promise<TurnResult> => {
  const to = addressing(turn);
  if (to === "none") return { kind: "ignored" };
  const { action } = turn;
  if (action && !turn.sender.member) return { kind: "ignored" };
  if (action?.kind === "approve") {
    const done = await deps.proposals?.apply(action.id);
    if (done?.result.startsWith("Not done:")) {
      return { kind: "refused", text: done.result };
    }
    return done
      ? { kind: "applied", text: done.result }
      : {
          kind: "refused",
          text: "That proposal is gone, or isn't yours.",
        };
  }
  if (action?.kind === "reject") {
    return (await deps.proposals?.discard(action.id))
      ? { kind: "rejected", text: "Dropped. Nothing was changed." }
      : { kind: "refused", text: "That proposal is gone, or isn't yours." };
  }
  if (action?.kind === "pick") {
    if (!deps.decisions) return said({ outcome: "foreign" }, action.option);
    return said(
      await deps.decisions.decide(action.option, undefined, action.key),
      action.option,
    );
  }
  if (to !== "kado") return { kind: "conversation" };
  if (action?.kind === "cancel" || CANCEL.test(turn.text)) {
    if (!deps.control) return { kind: "conversation" };
    if (!turn.sender.member) return { kind: "ignored" };
    const stopped = await deps.control.cancel();
    if (stopped === "forbidden") {
      return {
        kind: "refused",
        text: "Only whoever asked for this, or someone who can write to the repository, can stop it.",
      };
    }
    return stopped === "stopped"
      ? { kind: "canceled", text: "Stopping." }
      : { kind: "refused", text: "Nothing of mine is running here." };
  }
  if (deps.decisions) {
    const options = await deps.decisions.pending();
    const pick = options.length ? parseOutcome(turn.text, options) : undefined;
    if (pick) {
      if (!turn.sender.member) return { kind: "ignored" };
      return said(
        await deps.decisions.decide(pick.outcome, pick.feedback, undefined),
        pick.outcome,
      );
    }
  }
  return { kind: "conversation" };
};
