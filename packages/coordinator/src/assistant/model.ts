import {
  BedrockRuntimeClient,
  ConverseCommand,
} from "@aws-sdk/client-bedrock-runtime";

/** One block of a chat message, in the shape Bedrock's Converse API uses. */
export type ChatBlock =
  | { readonly text: string }
  | {
      /** An image the model looks at; sent with a turn, never stored. */
      readonly image: {
        readonly format: "png" | "jpeg" | "gif" | "webp";
        readonly source: { readonly bytes: Uint8Array };
      };
    }
  | {
      /** A document the model reads; sent with a turn, never stored. */
      readonly document: {
        readonly format:
          | "pdf"
          | "txt"
          | "csv"
          | "md"
          | "html"
          | "doc"
          | "docx"
          | "xls"
          | "xlsx";
        /** Letters, digits, spaces, hyphens, parentheses and brackets only. */
        readonly name: string;
        readonly source: { readonly bytes: Uint8Array };
      };
    }
  | {
      readonly toolUse: {
        readonly toolUseId: string;
        readonly name: string;
        readonly input: unknown;
      };
    }
  | {
      readonly toolResult: {
        readonly toolUseId: string;
        readonly content: ReadonlyArray<{ json: unknown } | { text: string }>;
        readonly status?: "success" | "error";
      };
    };

export interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly content: ReadonlyArray<ChatBlock>;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the tool's input. */
  readonly inputSchema: Record<string, unknown>;
}

/** Tokens one model call used, as the provider counted them. */
export interface ChatUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface ChatReply {
  readonly message: ChatMessage;
  /** "tool_use" when the model wants tools run before it answers. */
  readonly stopReason: string;
  /** What the call used, when the provider says. */
  readonly usage?: ChatUsage;
}

/** A chat model the assistant talks to. Bedrock in the cloud, scripted in specs. */
export interface ChatModel {
  /** The model's id, for pricing what it used. */
  readonly modelId?: string;
  converse(args: {
    readonly system: string;
    readonly messages: ReadonlyArray<ChatMessage>;
    readonly tools: ReadonlyArray<ToolSpec>;
  }): Promise<ChatReply>;
}

/** Claude through Bedrock's Converse API, with Kado's own AWS access. */
export class BedrockChatModel implements ChatModel {
  public constructor(
    public readonly modelId: string,
    private readonly client: BedrockRuntimeClient = new BedrockRuntimeClient(
      {},
    ),
    private readonly maxTokens = 2000,
  ) {}

  public async converse(args: {
    readonly system: string;
    readonly messages: ReadonlyArray<ChatMessage>;
    readonly tools: ReadonlyArray<ToolSpec>;
  }): Promise<ChatReply> {
    const result = await this.client.send(
      new ConverseCommand({
        modelId: this.modelId,
        system: [{ text: args.system }],
        messages: args.messages as never,
        // Bedrock refuses an empty tool list, so none is no toolConfig.
        ...(args.tools.length
          ? {
              toolConfig: {
                tools: args.tools.map((t) => ({
                  toolSpec: {
                    name: t.name,
                    description: t.description,
                    inputSchema: { json: t.inputSchema as never },
                  },
                })),
              },
            }
          : {}),
        inferenceConfig: { maxTokens: this.maxTokens },
      }),
    );
    const message = result.output?.message as ChatMessage | undefined;
    if (!message) throw new Error("the model returned no message");
    const usage = result.usage;
    return {
      message,
      stopReason: String(result.stopReason ?? "end_turn"),
      ...(usage
        ? {
            usage: {
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
              cacheReadTokens: usage.cacheReadInputTokens ?? 0,
              cacheWriteTokens: usage.cacheWriteInputTokens ?? 0,
            },
          }
        : {}),
    };
  }
}
