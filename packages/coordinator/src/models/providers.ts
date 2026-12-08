import type { ModelCatalog } from "@kado/protocol";
import { BedrockChatModel, type ChatModel } from "../assistant/model";

/** API keys for providers that need one, from Kado's model keys secret. */
export interface ModelKeys {
  readonly anthropic?: string;
  readonly openai?: string;
}

const textOf = (content: ReadonlyArray<unknown>) =>
  content
    .flatMap((b) =>
      b && typeof b === "object" && "text" in b
        ? [String((b as { text: string }).text)]
        : [],
    )
    .join("\n");

/** A model on the Anthropic API. Text only: the router needs no tools. */
export class AnthropicChatModel implements ChatModel {
  public constructor(
    private readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = "https://api.anthropic.com",
  ) {}

  public async converse(args: Parameters<ChatModel["converse"]>[0]) {
    const response = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 400,
        system: args.system,
        messages: args.messages.map((m) => ({
          role: m.role,
          content: textOf(m.content),
        })),
      }),
    });
    const json = (await response.json()) as {
      content?: Array<{ type: string; text?: string }>;
      stop_reason?: string;
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(json.error?.message ?? `anthropic ${response.status}`);
    }
    return {
      message: {
        role: "assistant" as const,
        content: (json.content ?? []).flatMap((c) =>
          c.text ? [{ text: c.text }] : [],
        ),
      },
      stopReason: json.stop_reason ?? "end_turn",
    };
  }
}

/** A model on any OpenAI-compatible API: OpenAI, Azure, Ollama, LM Studio. */
export class OpenAIChatModel implements ChatModel {
  public constructor(
    private readonly model: string,
    private readonly apiKey: string | undefined,
    private readonly baseUrl = "https://api.openai.com/v1",
  ) {}

  public async converse(args: Parameters<ChatModel["converse"]>[0]) {
    const response = await fetch(
      `${this.baseUrl.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: "system", content: args.system },
            ...args.messages.map((m) => ({
              role: m.role,
              content: textOf(m.content),
            })),
          ],
        }),
      },
    );
    const json = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string };
        finish_reason?: string;
      }>;
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(json.error?.message ?? `openai ${response.status}`);
    }
    const choice = json.choices?.[0];
    return {
      message: {
        role: "assistant" as const,
        content: [{ text: choice?.message?.content ?? "" }],
      },
      stopReason: choice?.finish_reason ?? "stop",
    };
  }
}

/** The router's model, from wherever the catalog says it's served. */
export const routerModel = (
  catalog: ModelCatalog,
  keys: ModelKeys,
): ChatModel => {
  const { provider, model, baseUrl } = catalog.router;
  switch (provider) {
    case "bedrock":
      return new BedrockChatModel(model);
    case "anthropic":
      if (!keys.anthropic) throw new Error("no Anthropic API key is stored");
      return new AnthropicChatModel(model, keys.anthropic, baseUrl);
    case "openai":
      return new OpenAIChatModel(model, keys.openai, baseUrl);
  }
};
