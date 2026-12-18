import { z } from "zod";
import type { ChatMessage, ToolSpec } from "./model";
import type { SkippedFile } from "../attachments";

/** Who's talking to the assistant, and where. */
export interface AssistantContext {
  readonly team: string;
  readonly channel: string;
  readonly threadTs: string;
  /** The Slack person, and their GitHub login once they've signed in. */
  readonly user: string;
  readonly userName: string;
  readonly login?: string;
  /** The GitHub organizations the workspace may direct; nothing else is visible. */
  readonly owners: ReadonlyArray<string>;
  readonly workspaceName?: string;
  /**
   * Set by a turn for the tool it runs: the tool calls it with a link the
   * moment something exists, so the reply has it if the tool outlasts the turn.
   */
  readonly progress?: (link: string) => void;
  /** The run answering, for limits that count per run. */
  readonly assignmentId?: string;
  /** A scheduled check-in on this board ("owner/number"): Kado is asking. */
  readonly checkin?: string;
  /** The task this conversation is about, when it has one. */
  readonly taskId?: string;
  /** Where the conversation is: Slack (the default), a GitHub thread, a terminal (`kado chat`), or an MCP client. */
  readonly surface?: "slack" | "github" | "cli" | "mcp";
  /**
   * A connector's own words for where the conversation is, such as "Microsoft
   * Teams", for a surface that isn't one of the above. It stands in for the
   * terminal wording in the prompt.
   */
  readonly surfaceName?: string;
  /** On GitHub, the issue or PR being talked on, as owner/repo#number. */
  readonly where?: string;
  /**
   * The message asks for code work in this repository: start it, on the
   * issue it names, or on a ticket opened for it first.
   */
  readonly work?: {
    readonly repository: string;
    readonly issue?: number;
    /** The role the router picked for it, by name. */
    readonly role?: string;
  };
  /**
   * A code run's repositories (its own, its workspace's and its related
   * ones). Searches and listings show only these; absent, the workspace's
   * organizations are the limit.
   */
  readonly scope?: ReadonlyArray<string>;
  /** How many images the conversation shared, which the turn can see. */
  readonly images?: number;
  /** Files shared in the conversation that couldn't be read, with why. */
  readonly skippedFiles?: ReadonlyArray<SkippedFile>;
  /** Post in the conversation's thread, with Block Kit blocks if given. */
  post(text: string, blocks?: ReadonlyArray<unknown>): Promise<void>;
}

export interface Tool {
  readonly spec: ToolSpec;
  run(
    input: Record<string, unknown>,
    context: AssistantContext,
  ): Promise<unknown>;
}

/** A tool's answer when it won't do what was asked, with the reason for the model. */
export class Refused extends Error {}

/** Messages kept per conversation. */
const MAX_MESSAGES = 40;
/** What a conversation may take up in the table. */
const MAX_BYTES = 300_000;

export const conversationOf = (c: {
  team: string;
  channel: string;
  threadTs: string;
}) => `slack:${c.team}:${c.channel}:${c.threadTs}`;

/** A tool's result that Bedrock takes as it is: an object, not a list. */
const ToolOutput = z.record(z.string(), z.unknown());

/** Bedrock takes only an object as a tool's result: wrap lists and values. */
export const asObject = (out: unknown): Record<string, unknown> => {
  const object = ToolOutput.safeParse(out);
  return object.success ? object.data : { result: out ?? null };
};

/**
 * Keep the newest messages within the limits, starting at a message from a
 * person (never at a tool's result, which needs the call before it).
 */
export const trim = (
  messages: ReadonlyArray<ChatMessage>,
): Array<ChatMessage> => {
  let kept = messages.slice(-MAX_MESSAGES);
  const startsClean = (m: ReadonlyArray<ChatMessage>) =>
    m.length === 0 ||
    (m[0].role === "user" && m[0].content.every((b) => "text" in b));
  const fits = (m: ReadonlyArray<ChatMessage>) =>
    Buffer.byteLength(JSON.stringify(m)) <= MAX_BYTES;
  while (kept.length > 0 && (!startsClean(kept) || !fits(kept))) {
    kept = kept.slice(1);
  }
  return kept;
};
