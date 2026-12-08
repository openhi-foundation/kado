/**
 * What the model proxy lets through in a model call's body and beta
 * headers. A provider can run tools of its own (web search and fetch, MCP
 * servers, code execution) and fetch URLs named in a message, and those
 * reach hosts the egress allowlist never sees. So each body is checked
 * against the fields the agents Kado runs actually send, and anything
 * that would make the provider reach out for the run is refused.
 */

/** Which API a request is for, as the proxy routes it. */
export type ModelApi =
  | "anthropic-messages"
  | "bedrock-invoke"
  | "bedrock-converse"
  | "bedrock-count-tokens"
  | "openai-responses"
  | "openai-chat"
  | "openrouter-chat";

/** The result of a check: a reason to refuse, or the betas to send. */
export interface ModelRequestCheck {
  readonly refusal?: string;
  /** Beta names dropped because they're unknown here; for the log. */
  readonly dropped: ReadonlyArray<string>;
}

const ANTHROPIC_FIELDS = new Set([
  "model",
  "messages",
  "system",
  "max_tokens",
  "metadata",
  "stop_sequences",
  "stream",
  "temperature",
  "top_p",
  "top_k",
  "tools",
  "tool_choice",
  "thinking",
  "context_management",
  "service_tier",
  "output_format",
  "output_config",
]);

/** Bedrock's InvokeModel takes Anthropic's body, minus the model. */
const BEDROCK_INVOKE_FIELDS = new Set([
  ...[...ANTHROPIC_FIELDS].filter((f) => f !== "model"),
  "anthropic_version",
  "anthropic_beta",
]);

const CONVERSE_FIELDS = new Set([
  "messages",
  "system",
  "inferenceConfig",
  "toolConfig",
  "additionalModelRequestFields",
  "additionalModelResponseFieldPaths",
  "guardrailConfig",
  "requestMetadata",
  "performanceConfig",
]);

const RESPONSES_FIELDS = new Set([
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "store",
  "stream",
  "stream_options",
  "include",
  "prompt_cache_key",
  "prompt_cache_retention",
  "text",
  "max_output_tokens",
  "max_tool_calls",
  "temperature",
  "top_p",
  "top_logprobs",
  "previous_response_id",
  "conversation",
  "truncation",
  "user",
  "metadata",
  "service_tier",
  "safety_identifier",
]);

const CHAT_FIELDS = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "stop",
  "n",
  "seed",
  "user",
  "metadata",
  "store",
  "service_tier",
  "reasoning_effort",
  "response_format",
  "frequency_penalty",
  "presence_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "prediction",
  "prompt_cache_key",
  "safety_identifier",
  "verbosity",
]);

/**
 * OpenRouter's own sampling and accounting fields. Its routing fields
 * (`models`, `route`, `provider`), `plugins` (web search among them) and
 * `transforms` aren't here: they choose models or features past the
 * run's allowlist.
 */
const OPENROUTER_FIELDS = new Set([
  ...CHAT_FIELDS,
  "usage",
  "reasoning",
  "include_reasoning",
  "top_k",
  "top_a",
  "min_p",
  "repetition_penalty",
]);

/**
 * Typed Anthropic tools that run on the agent's side: the model asks and
 * the agent does the work, so nothing leaves through the provider. Tool
 * search only searches the request's own tool list.
 */
const ANTHROPIC_CLIENT_TOOL =
  /^(bash|text_editor|computer|memory)_\d{8}$|^tool_search_tool_(regex|bm25)(_\d{8})?$|^custom$/;

/** OpenAI tool types the agent runs itself. */
const OPENAI_CLIENT_TOOL = /^(function|custom|local_shell|shell|apply_patch)$/;

/** Content blocks that only a provider-run tool or a fetched file makes. */
const ANTHROPIC_SERVER_BLOCK =
  /^(server_tool_use|mcp_tool_use|mcp_tool_result|container_upload|web_search_tool_result|web_fetch_tool_result|code_execution_tool_result|bash_code_execution_tool_result|text_editor_code_execution_tool_result)$/;

/**
 * Anthropic beta names Claude Code and the SDKs use for features that
 * run on the agent's side or only change how the reply comes back.
 */
const CLIENT_BETAS = [
  /^claude-code-\d{8}$/,
  /^interleaved-thinking-/,
  /^fine-grained-tool-streaming-/,
  /^context-management-/,
  /^prompt-caching-/,
  /^extended-cache-ttl-/,
  /^token-efficient-tools-/,
  /^output-128k-/,
  /^context-1m-/,
  /^oauth-\d{4}-\d{2}-\d{2}$/,
  /^effort-/,
  /^structured-outputs-/,
  /^computer-use-/,
  /^tool-examples-/,
  /^advanced-tool-use-/,
  /^tool-search-tool-/,
  /^max-tokens-/,
  /^messages-\d{4}-\d{2}-\d{2}$/,
  /^redact-thinking-/,
];

/** Betas for features the provider runs: refused, never dropped quietly. */
const SERVER_BETAS =
  /^(mcp-client|code-execution|web-fetch|web-search|files-api|skills)-/;

type Json = unknown;
const isObject = (value: Json): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The beta names in an `anthropic-beta` header or Bedrock's
 * `anthropic_beta` field: the refused one, or the ones to keep and drop.
 * An unknown name is dropped rather than refused, so a new client-side
 * beta degrades instead of stopping runs; every feature a provider runs
 * also needs a body field or tool type, which the body check refuses.
 */
export const checkBetas = (
  betas: ReadonlyArray<string>,
): { refused?: string; kept: Array<string>; dropped: Array<string> } => {
  const kept: Array<string> = [];
  const dropped: Array<string> = [];
  for (const raw of betas) {
    const beta = raw.trim().toLowerCase();
    if (!beta) continue;
    if (SERVER_BETAS.test(beta)) return { refused: beta, kept, dropped };
    if (CLIENT_BETAS.some((re) => re.test(beta))) kept.push(beta);
    else dropped.push(beta);
  }
  return { kept, dropped };
};

const unknownField = (
  body: Record<string, Json>,
  allowed: ReadonlySet<string>,
): string | undefined => Object.keys(body).find((key) => !allowed.has(key));

/** A URL the provider would fetch: anything but inline data. */
const remoteUrl = (value: Json): boolean =>
  typeof value === "string" && !/^data:/i.test(value.trim());

const anthropicBlocks = (blocks: Json): string | undefined => {
  if (!Array.isArray(blocks)) return undefined;
  for (const block of blocks) {
    if (!isObject(block)) continue;
    const type = typeof block.type === "string" ? block.type : "";
    if (ANTHROPIC_SERVER_BLOCK.test(type)) {
      return `a ${type} block, which only a tool the provider runs makes`;
    }
    if (isObject(block.source)) {
      const kind = block.source.type;
      if (kind === "url" || kind === "file") {
        return `a ${type || "content"} block with a ${kind} source, which the provider would fetch; send the content inline instead`;
      }
    }
    // A tool result carries its own blocks.
    const nested = anthropicBlocks(block.content);
    if (nested) return nested;
  }
  return undefined;
};

const anthropicTools = (tools: Json): string | undefined => {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) return "tools that aren't a list";
  for (const tool of tools) {
    if (!isObject(tool)) return "a tool that isn't an object";
    const type = tool.type;
    if (type === undefined || type === null) {
      if (!isObject(tool.input_schema)) {
        return `the tool ${String(tool.name ?? "")} with no input_schema`;
      }
      continue;
    }
    if (typeof type !== "string" || !ANTHROPIC_CLIENT_TOOL.test(type)) {
      return `the tool type ${String(type)}, which the provider runs itself`;
    }
  }
  return undefined;
};

const anthropicBody = (
  body: Record<string, Json>,
  allowed: ReadonlySet<string>,
): string | undefined => {
  const field = unknownField(body, allowed);
  if (field) return `the field ${field}`;
  const tools = anthropicTools(body.tools);
  if (tools) return tools;
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isObject(message)) continue;
      const found = anthropicBlocks(message.content);
      if (found) return found;
    }
  }
  return anthropicBlocks(body.system);
};

/** OpenAI's content parts: image and file URLs the provider would fetch. */
const openaiParts = (parts: Json): string | undefined => {
  if (!Array.isArray(parts)) return undefined;
  for (const part of parts) {
    if (!isObject(part)) continue;
    const image = isObject(part.image_url)
      ? part.image_url.url
      : part.image_url;
    if (part.image_url !== undefined && remoteUrl(image)) {
      return "an image URL, which the provider would fetch; send it inline as data";
    }
    if (part.file_url !== undefined && remoteUrl(part.file_url)) {
      return "a file URL, which the provider would fetch; send it inline as data";
    }
    if (isObject(part.file) && part.file.file_url !== undefined) {
      return "a file URL, which the provider would fetch; send it inline as data";
    }
    const nested = openaiParts(part.content);
    if (nested) return nested;
  }
  return undefined;
};

const openaiTools = (tools: Json): string | undefined => {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) return "tools that aren't a list";
  for (const tool of tools) {
    if (!isObject(tool)) return "a tool that isn't an object";
    const type = String(tool.type ?? "");
    // Codex's cached search reads OpenAI's own index, never a live page.
    if (type === "web_search" && tool.external_web_access === false) continue;
    if (!OPENAI_CLIENT_TOOL.test(type)) {
      return `the tool type ${type || "(none)"}, which the provider runs itself`;
    }
  }
  return undefined;
};

const openaiBody = (
  body: Record<string, Json>,
  allowed: ReadonlySet<string>,
  openrouter: boolean,
): string | undefined => {
  const field = unknownField(body, allowed);
  if (field) return `the field ${field}`;
  if (
    openrouter &&
    typeof body.model === "string" &&
    /:online$/i.test(body.model)
  ) {
    return "OpenRouter's :online model suffix, which adds web search";
  }
  const tools = openaiTools(body.tools);
  if (tools) return tools;
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items) {
    if (!isObject(item)) continue;
    const found = openaiParts(item.content) ?? openaiParts([item]);
    if (found) return found;
  }
  return undefined;
};

const converseBody = (body: Record<string, Json>): string | undefined => {
  const field = unknownField(body, CONVERSE_FIELDS);
  if (field) return `the field ${field}`;
  const config = body.toolConfig;
  if (isObject(config) && Array.isArray(config.tools)) {
    for (const tool of config.tools) {
      if (!isObject(tool)) return "a tool that isn't an object";
      const kinds = Object.keys(tool).filter(
        (k) => k !== "toolSpec" && k !== "cachePoint",
      );
      if (kinds.length) {
        return `the tool kind ${kinds[0]}, which the provider runs itself`;
      }
    }
  }
  const extra = body.additionalModelRequestFields;
  if (isObject(extra)) {
    if ("mcp_servers" in extra || "container" in extra) {
      return "a provider-run feature in additionalModelRequestFields";
    }
    const tools = anthropicTools(extra.tools);
    if (tools) return tools;
  }
  return undefined;
};

/**
 * Checks one model call's body and its beta names. Returns a refusal
 * reason the agent will read, or the betas to send on. `local` (the
 * person's own server) isn't checked: it runs no tools of its own.
 */
export const checkModelRequest = (
  api: ModelApi,
  body: Buffer,
  betaHeader: string | undefined,
): ModelRequestCheck & { betas?: Array<string>; body?: Buffer } => {
  const fromHeader = betaHeader?.split(",") ?? [];
  const header = checkBetas(fromHeader);
  if (header.refused) {
    return {
      refusal: `the anthropic-beta ${header.refused} turns on a feature the provider runs, which could reach hosts outside the run's egress allowlist`,
      dropped: header.dropped,
    };
  }
  let parsed: Json = {};
  if (body.length) {
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return { refusal: "a body that isn't JSON", dropped: header.dropped };
    }
  }
  if (!isObject(parsed)) {
    return {
      refusal: "a body that isn't a JSON object",
      dropped: header.dropped,
    };
  }
  let reason: string | undefined;
  let rewritten: Buffer | undefined;
  let dropped = header.dropped;
  switch (api) {
    case "anthropic-messages":
      reason = anthropicBody(parsed, ANTHROPIC_FIELDS);
      break;
    case "bedrock-invoke": {
      reason = anthropicBody(parsed, BEDROCK_INVOKE_FIELDS);
      if (!reason && parsed.anthropic_beta !== undefined) {
        const list = Array.isArray(parsed.anthropic_beta)
          ? parsed.anthropic_beta.map(String)
          : [];
        const inBody = checkBetas(list);
        if (inBody.refused) {
          reason = `the anthropic_beta ${inBody.refused}, a feature the provider runs`;
        } else if (inBody.dropped.length) {
          dropped = [...dropped, ...inBody.dropped];
          rewritten = Buffer.from(
            JSON.stringify({ ...parsed, anthropic_beta: inBody.kept }),
          );
        }
      }
      break;
    }
    case "bedrock-converse":
      reason = converseBody(parsed);
      break;
    case "bedrock-count-tokens": {
      const input = parsed.input;
      const invoke =
        isObject(input) && isObject(input.invokeModel)
          ? input.invokeModel.body
          : undefined;
      const converse =
        isObject(input) && isObject(input.converse)
          ? input.converse
          : undefined;
      if (typeof invoke === "string") {
        try {
          const inner = JSON.parse(
            Buffer.from(invoke, "base64").toString("utf8"),
          ) as Json;
          if (isObject(inner)) {
            reason = anthropicBody(inner, BEDROCK_INVOKE_FIELDS);
          }
        } catch {
          reason = "a count-tokens body that isn't JSON";
        }
      } else if (converse) {
        reason = converseBody(converse);
      }
      break;
    }
    case "openai-responses":
      if (parsed.background === true) {
        reason = "a background response, which outlives the run";
      } else {
        reason = openaiBody(parsed, RESPONSES_FIELDS, false);
      }
      break;
    case "openai-chat":
      reason = openaiBody(parsed, CHAT_FIELDS, false);
      break;
    case "openrouter-chat":
      reason = openaiBody(parsed, OPENROUTER_FIELDS, true);
      break;
  }
  if (reason) return { refusal: reason, dropped };
  return {
    dropped,
    ...(fromHeader.length ? { betas: header.kept } : {}),
    ...(rewritten ? { body: rewritten } : {}),
  };
};
