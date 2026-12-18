import { containsDecoy, describeHits, scanOutbound } from "@kado/protocol";
import { z } from "zod";
import type { CliChat, CliChatReply } from "./cli-chat";
import { CoordinatorError } from "./errors";

/** The MCP revision Kado speaks over Streamable HTTP. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** The largest request body Kado reads, in bytes. */
export const MCP_MAX_BODY = 64_000;
/** The longest any one text argument may be. */
export const MCP_MAX_TEXT = 20_000;
/** Calls one person may make in a window. */
export const MCP_RATE_LIMIT = 30;
export const MCP_RATE_WINDOW_MS = 60_000;
/** People whose windows are kept before expired ones are pruned. */
const MCP_MAX_TRACKED = 1_000;

/** One line of the audit log: who called what, never what they said. */
export interface McpAudit {
  readonly at: string;
  readonly login: string;
  readonly method: string;
  readonly tool?: string;
  readonly org?: string;
  readonly outcome: "ok" | "error" | "rate_limited" | "withheld" | "denied";
  readonly inputChars: number;
  readonly ms: number;
  /** Why a call was denied, never the token. */
  readonly reason?: string;
}

export interface McpOptions {
  readonly chat: Pick<CliChat, "chat" | "orgsOf">;
  readonly audit?: (entry: McpAudit) => void;
  readonly now?: () => number;
  readonly limit?: number;
  readonly windowMs?: number;
}

const Text = z.string().min(1).max(MCP_MAX_TEXT);
const Org = z.string().min(1).max(100);
const Ref = z.string().min(1).max(200);

interface Tool {
  readonly name: string;
  readonly description: string;
  readonly properties: Record<string, unknown>;
  readonly required: ReadonlyArray<string>;
  readonly schema: z.ZodType<Record<string, unknown>>;
  /** The message to put to Kado's assistant, or a confirmation. */
  readonly ask: (
    args: Record<string, unknown>,
  ) => { message: string } | { confirm: Array<string> };
}

const str = (description: string) => ({ type: "string", description });
const orgProp = str("The Kado org, by id, GitHub organization or name.");

/**
 * Every tool asks Kado's own assistant, as the person signed in, so it
 * keeps the assistant's tools, its guard, the human merge rule and the
 * hold-for-a-yes on anything that changes something. None of them can
 * merge or approve for the caller: `review_proposal` is the caller's own yes.
 */
const quote = (value: unknown) => JSON.stringify(value);
const TOOLS: ReadonlyArray<Tool> = [
  {
    name: "chat",
    description: "Talk to Kado about your org's work.",
    properties: {
      org: orgProp,
      message: str("What to say."),
      conversationId: str("Carry on an earlier conversation."),
    },
    required: ["org", "message"],
    schema: z.object({
      org: Org,
      message: Text,
      conversationId: Ref.optional(),
    }),
    ask: (a) => ({ message: (a as { message: string }).message }),
  },
  {
    name: "create_card",
    description:
      "Propose a new card (issue). Kado holds it for your yes; nothing is opened until review_proposal.",
    properties: {
      org: orgProp,
      repository: str("owner/repo to file it in."),
      title: str("The card's title."),
      body: str("What it should say."),
    },
    required: ["org", "repository", "title"],
    schema: z.object({
      org: Org,
      repository: Ref,
      title: Text,
      body: Text.optional(),
    }),
    ask: (a) => {
      const { repository, title, body } = a as Record<string, string>;
      return {
        message: `Propose opening an issue (propose_issue, never create_issue) in ${quote(repository)} titled ${quote(title)}${body ? ` with this description: ${quote(body)}` : ""}.`,
      };
    },
  },
  {
    name: "start_work",
    description: "Start Kado working on a card.",
    properties: { org: orgProp, card: str("owner/repo#number") },
    required: ["org", "card"],
    schema: z.object({ org: Org, card: Ref }),
    ask: (a) => ({
      message: `Start work on ${quote((a as { card: string }).card)}.`,
    }),
  },
  {
    name: "steer_work",
    description: "Send feedback to work in progress on a card.",
    properties: {
      org: orgProp,
      card: str("owner/repo#number"),
      feedback: str("What to change."),
    },
    required: ["org", "card", "feedback"],
    schema: z.object({ org: Org, card: Ref, feedback: Text }),
    ask: (a) => {
      const { card, feedback } = a as Record<string, string>;
      return {
        message: `Send this feedback to the work on ${quote(card)}: ${quote(feedback)}`,
      };
    },
  },
  {
    name: "cancel_work",
    description: "Cancel work in progress on a card.",
    properties: { org: orgProp, card: str("owner/repo#number") },
    required: ["org", "card"],
    schema: z.object({ org: Org, card: Ref }),
    ask: (a) => ({
      message: `Cancel the work on ${quote((a as { card: string }).card)}.`,
    }),
  },
  {
    name: "status",
    description: "Where work on a card (or all current work) stands.",
    properties: { org: orgProp, card: str("owner/repo#number, optional.") },
    required: ["org"],
    schema: z.object({ org: Org, card: Ref.optional() }),
    ask: (a) => {
      const card = (a as { card?: string }).card;
      return {
        message: card
          ? `What is the status of the work on ${quote(card)}?`
          : "What is the status of the work in progress?",
      };
    },
  },
  {
    name: "board_overview",
    description: "An overview of a project board.",
    properties: { org: orgProp, board: str("A board, optional.") },
    required: ["org"],
    schema: z.object({ org: Org, board: Ref.optional() }),
    ask: (a) => {
      const board = (a as { board?: string }).board;
      return {
        message: board
          ? `Give me a board overview of ${quote(board)}.`
          : "Give me a board overview.",
      };
    },
  },
  {
    name: "answer_question",
    description: "Answer a question Kado asked on a card.",
    properties: {
      org: orgProp,
      card: str("owner/repo#number"),
      answer: str("Your answer."),
    },
    required: ["org", "card", "answer"],
    schema: z.object({ org: Org, card: Ref, answer: Text }),
    ask: (a) => {
      const { card, answer } = a as Record<string, string>;
      return {
        message: `Answer Kado's open question on ${quote(card)} with: ${quote(answer)}`,
      };
    },
  },
  {
    name: "review_proposal",
    description:
      "Say yes to proposals an earlier reply held, by id. Only you can do this; nothing else carries a proposal out.",
    properties: {
      org: orgProp,
      proposals: { type: "array", items: { type: "string" } },
    },
    required: ["org", "proposals"],
    schema: z.object({ org: Org, proposals: z.array(Ref).min(1).max(20) }),
    ask: (a) => ({ confirm: (a as { proposals: Array<string> }).proposals }),
  },
];

const Rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().max(100),
  params: z.record(z.string(), z.unknown()).optional(),
});

type Id = string | number | null;
const result = (id: Id, value: unknown) => ({
  jsonrpc: "2.0",
  id,
  result: value,
});
const failure = (id: Id, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

/** What a reply reads as to an MCP client, with the proposals it holds. */
const render = (reply: CliChatReply) => {
  const lines = [reply.reply];
  for (const a of reply.actions) {
    lines.push(
      `Did ${a.tool}${a.maybe ? " (maybe)" : ""}: ${a.links.join(", ")}`,
    );
  }
  for (const p of reply.pending) {
    lines.push(
      `Awaiting your yes (${p.id}): ${p.summary}\nCall review_proposal with this id to carry it out.`,
    );
  }
  return lines.join("\n\n");
};

/**
 * Everything Kado says to an MCP client passes this: the secret scan and
 * the decoy check. A hit replaces the whole text with a notice.
 */
const guarded = (text: string) => {
  const hits = scanOutbound(text, { where: "prose" });
  if (containsDecoy(text)) {
    return {
      text: "Kado withheld this answer because it holds a planted decoy credential.",
      withheld: true,
    };
  }
  return hits.length
    ? {
        text: `Kado withheld this answer because it ${describeHits(hits)}.`,
        withheld: true,
      }
    : { text, withheld: false };
};

/**
 * Kado as an MCP server over Streamable HTTP (JSON responses, no
 * streaming). The caller is already signed in; every tool asks as them,
 * in an org they belong to, and every answer passes the outbound secret
 * scan before it leaves.
 */
export class McpServer {
  private readonly calls = new Map<string, Array<number>>();

  public constructor(private readonly options: McpOptions) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  /** Records a refused call, such as one that never signed in. */
  public denied(reason: string, raw?: string) {
    this.options.audit?.({
      at: new Date(this.now()).toISOString(),
      login: "-",
      method: "-",
      outcome: "denied",
      inputChars: raw?.length ?? 0,
      ms: 0,
      reason,
    });
  }

  /** Whether a person has used up their calls for the window. */
  private limited(login: string) {
    const windowMs = this.options.windowMs ?? MCP_RATE_WINDOW_MS;
    const now = this.now();
    // Drop people whose window has passed, so the map holds only the active.
    if (this.calls.size >= MCP_MAX_TRACKED) {
      for (const [who, times] of this.calls) {
        if (times.every((t) => now - t >= windowMs)) this.calls.delete(who);
      }
    }
    const recent = (this.calls.get(login) ?? []).filter(
      (t) => now - t < windowMs,
    );
    if (recent.length >= (this.options.limit ?? MCP_RATE_LIMIT)) {
      this.calls.set(login, recent);
      return true;
    }
    this.calls.set(login, [...recent, now]);
    return false;
  }

  /** One POSTed JSON-RPC message; `undefined` is a 202 with no body. */
  public async handle(login: string, raw: string | undefined) {
    const started = this.now();
    const text = raw ?? "";
    if (Buffer.byteLength(text) > MCP_MAX_BODY) {
      this.denied("too large", text);
      throw new CoordinatorError("bad_request", "that request is too large");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return failure(null, -32700, "parse error");
    }
    const parsed = Rpc.safeParse(json);
    if (!parsed.success) return failure(null, -32600, "invalid request");
    const { id, method, params } = parsed.data;
    const audit = (
      outcome: McpAudit["outcome"],
      extra: { tool?: string; org?: string } = {},
    ) =>
      this.options.audit?.({
        at: new Date(started).toISOString(),
        login,
        method,
        ...extra,
        outcome,
        inputChars: text.length,
        ms: this.now() - started,
      });

    if (this.limited(login)) {
      audit("rate_limited");
      return id === undefined
        ? undefined
        : failure(id, -32000, "too many requests; slow down");
    }
    if (id === undefined) {
      audit("ok");
      return undefined;
    }
    switch (method) {
      case "initialize":
        audit("ok");
        return result(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "kado", version: "1" },
        });
      case "ping":
        audit("ok");
        return result(id, {});
      case "tools/list":
        audit("ok");
        return result(id, {
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: {
              type: "object",
              properties: t.properties,
              required: t.required,
            },
          })),
        });
      case "tools/call":
        return this.call(login, id, params, audit);
      default:
        audit("error");
        return failure(id, -32601, `no such method ${method}`);
    }
  }

  private async call(
    login: string,
    id: Id,
    params: Record<string, unknown> | undefined,
    audit: (
      outcome: McpAudit["outcome"],
      extra?: { tool?: string; org?: string },
    ) => void,
  ) {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) {
      audit("error");
      return failure(id, -32602, "no such tool");
    }
    const args = tool.schema.safeParse(params?.arguments ?? {});
    if (!args.success) {
      audit("error", { tool: tool.name });
      return failure(id, -32602, "invalid arguments");
    }
    const org = args.data.org as string;
    const asked = tool.ask(args.data as Record<string, unknown>);
    try {
      const reply = await this.options.chat.chat(login, {
        org,
        ...asked,
        surface: "mcp",
        ...("message" in asked && args.data.conversationId
          ? { conversationId: args.data.conversationId as string }
          : {}),
      });
      // The whole rendering: reply, actions and held-proposal summaries.
      const { text, withheld } = guarded(
        `${render(reply)}\n\nconversationId: ${reply.conversationId}`,
      );
      audit(withheld ? "withheld" : "ok", { tool: tool.name, org });
      return result(id, {
        content: [{ type: "text", text }],
        isError: false,
      });
    } catch (error) {
      audit("error", { tool: tool.name, org });
      // Not being a member, or no such org, is the caller's to know; the rest isn't.
      const message =
        error instanceof CoordinatorError &&
        ["forbidden", "not_found", "bad_request"].includes(error.code)
          ? error.message
          : "Kado couldn't do that";
      return result(id, {
        content: [{ type: "text", text: guarded(message).text }],
        isError: true,
      });
    }
  }
}
