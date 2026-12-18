/**
 * What the model proxy lets through in a model call's body and beta
 * headers. A provider can run tools of its own (web search and fetch, MCP
 * servers, code execution) and fetch URLs named in a message, and those
 * reach hosts the egress allowlist never sees. So each body is checked
 * against the fields the agents Kado runs actually send, and anything
 * that would make the provider reach out for the run is refused.
 */

import { JsonValue } from "@kado/protocol";
import { z } from "zod";

/** Which API a request is for, as the proxy routes it. */
export type ModelApi =
  | "anthropic-messages"
  | "bedrock-invoke"
  | "bedrock-converse"
  | "bedrock-count-tokens"
  | "openai-responses"
  | "openai-chat"
  | "openrouter-responses"
  | "openrouter-chat"
  | "vertex-generate-content"
  | "vertex-count-tokens";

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
  "modelId",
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
const OPENAI_CLIENT_TOOL = /^(function|custom|apply_patch)$/;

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
  /^thinking-display-updates-/,
  /^thinking-token-count-/,
  /^per-turn-control-/,
  /^mid-conversation-tool-changes-/,
];

/** Betas for features the provider runs: refused, never dropped quietly. */
const SERVER_BETAS =
  /^(mcp-client|code-execution|web-fetch|web-search|files-api|skills)-/;

type Json = JsonValue;

/** A JSON value in a validation error, with structure kept readable. */
const JsonLabel = z
  .union([
    z.string(),
    z.number().transform(String),
    z.boolean().transform(String),
    z.null().transform(() => "null"),
    z.array(JsonValue).transform((value) => JSON.stringify(value)),
    z.record(z.string(), JsonValue).transform((value) => JSON.stringify(value)),
  ])
  .catch("");

const JsonRecord = z.record(z.string(), JsonValue);

const BedrockInvokeBody = z.looseObject({
  anthropic_beta: z.array(z.string()).optional(),
});

const BedrockCountTokensInvokeInput = z.strictObject({
  invokeModel: z.strictObject({
    body: z.base64(),
  }),
});

const BedrockCountTokensConverseInput = z.strictObject({
  converse: JsonRecord,
});

const BedrockCountTokensBody = z.strictObject({
  modelId: z.string().optional(),
  input: z.xor([
    BedrockCountTokensInvokeInput,
    BedrockCountTokensConverseInput,
  ]),
});

const COUNT_TOKENS_TOP_FIELDS = new Set(["input", "modelId"]);
const isObject = (value: Json): value is Record<string, Json> =>
  JsonRecord.safeParse(value).success;

/**
 * A body that is a JSON object. Because Zod's `z.json()` copies objects and
 * drops own `__proto__` keys, `parseJsonObject` checks for an own `__proto__`
 * key on the raw parsed value before passing it through `JsonObject`.
 */
const JsonObject = JsonValue.refine(isObject, "a JSON object");

const parseJsonObject = (
  text: string,
): { proto: boolean; object: ReturnType<typeof JsonObject.safeParse> } => {
  const value: unknown = JSON.parse(text);
  const proto =
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, "__proto__");
  return { proto, object: JsonObject.safeParse(value) };
};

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

/** A URI scheme (e.g. https://, http://, gs://) in a field that also allows raw base64. */
const remoteScheme = (value: Json): boolean =>
  typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim());

const openrouterModelRefusal = (model: Json): string | undefined => {
  if (typeof model !== "string") return undefined;
  const trimmed = model.trim();
  if (/:online(?::|$)/i.test(trimmed)) {
    return "OpenRouter's :online model suffix, which adds web search";
  }
  if (/@preset\//i.test(trimmed)) {
    return "an OpenRouter @preset/ slug, which can enable provider-run features";
  }
  if (/^openrouter\//i.test(trimmed)) {
    return "an openrouter/ meta-model slug, which can route outside the run's allowlist";
  }
  return undefined;
};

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
        return `the tool ${JsonLabel.parse(tool.name)} with no input_schema`;
      }
      continue;
    }
    if (typeof type !== "string" || !ANTHROPIC_CLIENT_TOOL.test(type)) {
      return `the tool type ${JsonLabel.parse(type)}, which the provider runs itself`;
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

/** OpenAI's content parts: image, video and file URLs the provider would fetch. */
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
    const video = isObject(part.video_url)
      ? part.video_url.url
      : part.video_url;
    if (part.video_url !== undefined && remoteUrl(video)) {
      return "a video URL, which the provider would fetch; send it inline as data";
    }
    if (
      isObject(part.input_video) &&
      part.input_video.video_url !== undefined
    ) {
      const inputVideo = isObject(part.input_video.video_url)
        ? part.input_video.video_url.url
        : part.input_video.video_url;
      if (remoteUrl(inputVideo)) {
        return "a video URL, which the provider would fetch; send it inline as data";
      }
    }
    if (part.file_url !== undefined && remoteUrl(part.file_url)) {
      return "a file URL, which the provider would fetch; send it inline as data";
    }
    if (part.file_data !== undefined && remoteScheme(part.file_data)) {
      return "a file URL, which the provider would fetch; send it inline as data";
    }
    if (isObject(part.file)) {
      if (part.file.file_url !== undefined) {
        return "a file URL, which the provider would fetch; send it inline as data";
      }
      if (
        part.file.file_data !== undefined &&
        remoteScheme(part.file.file_data)
      ) {
        return "a file URL, which the provider would fetch; send it inline as data";
      }
    }
    const nested = openaiParts(part.content);
    if (nested) return nested;
  }
  return undefined;
};

const openaiTools = (tools: Json, openrouter: boolean): string | undefined => {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) return "tools that aren't a list";
  for (const tool of tools) {
    if (!isObject(tool)) return "a tool that isn't an object";
    if (
      isObject(tool.environment) &&
      tool.environment.type === "container_auto"
    ) {
      return "a container_auto execution environment, which the provider runs itself";
    }
    const type = JsonLabel.parse(tool.type);
    // Codex's cached search reads OpenAI's own index, never a live page.
    if (
      !openrouter &&
      type === "web_search" &&
      tool.external_web_access === false
    ) {
      continue;
    }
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
  if (openrouter) {
    const slugRefusal = openrouterModelRefusal(body.model);
    if (slugRefusal) return slugRefusal;
  }
  const tools = openaiTools(body.tools, openrouter);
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

const normalizeModelId = (model: string): string =>
  model
    .trim()
    .replace(/\[[^\]]*\]$/, "")
    .toLowerCase();

const checkBedrockModelId = (
  value: Json,
  pathModel?: string,
): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !normalizeModelId(value)) {
    return "a modelId that isn't a non-empty string";
  }
  if (
    pathModel === undefined ||
    normalizeModelId(value) !== normalizeModelId(pathModel)
  ) {
    return "a modelId that doesn't match the request path";
  }
  return undefined;
};

const converseBody = (
  body: Record<string, Json>,
  pathModel?: string,
): string | undefined => {
  const field = unknownField(body, CONVERSE_FIELDS);
  if (field) return `the field ${field}`;
  const modelRefusal = checkBedrockModelId(body.modelId, pathModel);
  if (modelRefusal) return modelRefusal;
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
 * Gemini's JSON accepts the lowerCamelCase name and the proto field name
 * for every field, so each allowed field is listed under both spellings.
 */
const VERTEX_TOP_LEVEL: Record<string, string> = {
  contents: "contents",
  systemInstruction: "systemInstruction",
  system_instruction: "systemInstruction",
  tools: "tools",
  toolConfig: "toolConfig",
  tool_config: "toolConfig",
  generationConfig: "generationConfig",
  generation_config: "generationConfig",
  safetySettings: "safetySettings",
  safety_settings: "safetySettings",
  labels: "labels",
};

/** Shared Gemini model ID pattern (used by both request and route checks). */
export const GEMINI_MODEL_PATTERN = String.raw`gemini-[\w.-]+`;

const VERTEX_COUNT_TOKENS_MODEL = z
  .string()
  .regex(
    new RegExp(`^(?:(?:publishers/google/)?models/)?${GEMINI_MODEL_PATTERN}$`),
  );

const VERTEX_COUNT_TOKENS_TOP_LEVEL: Record<string, string> = {
  contents: "contents",
  instances: "instances",
  model: "model",
  systemInstruction: "systemInstruction",
  system_instruction: "systemInstruction",
  tools: "tools",
  generationConfig: "generationConfig",
  generation_config: "generationConfig",
};

const VERTEX_TOOL_FIELDS: Record<string, string> = {
  functionDeclarations: "functionDeclarations",
  function_declarations: "functionDeclarations",
};

/** Names each field once; undefined means a field outside the allowlist. */
const vertexFields = (
  obj: Record<string, Json>,
  allowed: Record<string, string>,
): { unknown?: string; duplicate?: string } => {
  const seen = new Set<string>();
  for (const key of Object.keys(obj)) {
    const canonical = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
    if (!canonical) return { unknown: key };
    if (seen.has(canonical)) return { duplicate: canonical };
    seen.add(canonical);
  }
  return {};
};

const formatVertexFieldError = (
  fields: { unknown?: string; duplicate?: string },
  formatUnknown: (key: string) => string,
): string | undefined => {
  if (fields.unknown) {
    return formatUnknown(fields.unknown);
  }

  if (fields.duplicate) {
    return `${fields.duplicate} given twice under different spellings`;
  }

  return undefined;
};

/**
 * A remote file reference on a Part, in either spelling. Looks inside a
 * functionResponse's own `parts` too, but never into its `response` JSON.
 */
const vertexPartFile = (content: Json, depth = 0): string | undefined => {
  if (!isObject(content)) return undefined;
  const parts = content.parts;
  if (!Array.isArray(parts)) return undefined;
  if (depth > 8) return "parts nested too deeply to check";
  for (const part of parts) {
    if (!isObject(part)) continue;
    if ("fileData" in part || "file_data" in part) {
      return "a fileData part, which the provider fetches from a remote URI";
    }
    for (const key of ["functionResponse", "function_response"]) {
      const hit = vertexPartFile(part[key], depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
};

const vertexTool = (tool: Json): string | undefined => {
  if (!isObject(tool)) {
    return "a tool that isn't an object";
  }

  return formatVertexFieldError(
    vertexFields(tool, VERTEX_TOOL_FIELDS),
    (key) => `the Gemini tool ${key}, which the provider runs itself`,
  );
};

const vertexTools = (tools: Json): string | undefined => {
  if (tools === undefined) {
    return undefined;
  }

  if (!Array.isArray(tools)) {
    return "tools that isn't a list";
  }

  for (const tool of tools) {
    const hit = vertexTool(tool);

    if (hit) {
      return hit;
    }
  }

  return undefined;
};

const vertexContentsFiles = (
  body: Record<string, Json>,
): string | undefined => {
  const instruction = body.systemInstruction ?? body.system_instruction;
  const contents = body.contents;
  const list = Array.isArray(contents)
    ? contents
    : contents === undefined
      ? []
      : [contents];
  const all = instruction === undefined ? list : [...list, instruction];

  for (const content of all) {
    const hit = vertexPartFile(content);

    if (hit) {
      return hit;
    }
  }

  return undefined;
};

const vertexCommonBody = (
  body: Record<string, Json>,
  allowed: Record<string, string>,
): string | undefined => {
  const topError = formatVertexFieldError(
    vertexFields(body, allowed),
    (key) => `the field ${key}, which the Gemini route doesn't allow`,
  );

  if (topError) {
    return topError;
  }

  return vertexTools(body.tools) ?? vertexContentsFiles(body);
};

const vertexInstanceFile = (value: Json, depth = 0): string | undefined => {
  if (Array.isArray(value)) {
    return vertexInstanceArray(value, depth + 1);
  }

  if (!isObject(value)) {
    return undefined;
  }

  if (depth > 8) {
    return "instances nested too deeply to check";
  }

  if (Object.hasOwn(value, "fileData") || Object.hasOwn(value, "file_data")) {
    return "a fileData part, which the provider fetches from a remote URI";
  }

  return vertexInstanceArray(Object.values(value), depth + 1);
};

const vertexInstanceArray = (
  items: ReadonlyArray<Json>,
  depth: number,
): string | undefined => {
  if (depth > 8) {
    return "instances nested too deeply to check";
  }

  for (const item of items) {
    const hit = vertexInstanceFile(item, depth);

    if (hit) {
      return hit;
    }
  }

  return undefined;
};

const vertexCountTokensModel = (model: Json): string | undefined => {
  if (model === undefined) {
    return undefined;
  }

  if (!VERTEX_COUNT_TOKENS_MODEL.safeParse(model).success) {
    return `the model ${JsonLabel.parse(model)}, which the Gemini countTokens route doesn't allow`;
  }

  return undefined;
};

const vertexCountTokensInstances = (instances: Json): string | undefined => {
  if (instances === undefined) {
    return undefined;
  }

  if (!Array.isArray(instances)) {
    return "instances that isn't a list";
  }

  return vertexInstanceArray(instances, 0);
};

/**
 * Vertex's generateContent body: an allowlist of top-level fields, only
 * function tools, and no remote files. Read-only; the bytes go on as sent.
 */
const vertexBody = (body: Record<string, Json>): string | undefined =>
  vertexCommonBody(body, VERTEX_TOP_LEVEL);

/**
 * Vertex's countTokens body: strict CountTokensRequest allowlist, Gemini
 * model validation, function-only tools, and no fileData in contents,
 * systemInstruction, or instances. Read-only; the bytes go on as sent.
 */
const vertexCountTokensBody = (
  body: Record<string, Json>,
): string | undefined =>
  vertexCommonBody(body, VERTEX_COUNT_TOKENS_TOP_LEVEL) ??
  vertexCountTokensModel(body.model) ??
  vertexCountTokensInstances(body.instances);

interface BedrockBodyResult {
  readonly refusal?: string;
  readonly dropped: Array<string>;
  readonly rewritten?: Buffer;
}

interface CountTokensInnerResult {
  readonly refusal?: string;
  readonly data?: Record<string, Json>;
}

const rewriteBetaBody = (
  body: Record<string, Json>,
  kept: Array<string>,
  dropped: Array<string>,
): BedrockBodyResult => ({
  dropped,
  rewritten: Buffer.from(JSON.stringify({ ...body, anthropic_beta: kept })),
});

const checkBedrockInvokeBetas = (
  body: Record<string, Json>,
  formatBody: (
    kept: Array<string>,
    dropped: Array<string>,
  ) => BedrockBodyResult,
): BedrockBodyResult => {
  const parsedBeta = BedrockInvokeBody.safeParse(body);

  if (!parsedBeta.success) {
    return {
      refusal: "anthropic_beta that isn't a list of strings",
      dropped: [],
    };
  }

  if (parsedBeta.data.anthropic_beta === undefined) {
    return { dropped: [] };
  }

  const inBody = checkBetas(parsedBeta.data.anthropic_beta);

  if (inBody.refused) {
    return {
      refusal: `the anthropic_beta ${inBody.refused}, a feature the provider runs`,
      dropped: inBody.dropped,
    };
  }

  if (inBody.dropped.length) {
    return formatBody(inBody.kept, inBody.dropped);
  }

  return { dropped: [] };
};

const handleBedrockInvoke = (body: Record<string, Json>): BedrockBodyResult => {
  const fieldReason = anthropicBody(body, BEDROCK_INVOKE_FIELDS);

  if (fieldReason) {
    return { refusal: fieldReason, dropped: [] };
  }

  return checkBedrockInvokeBetas(body, (kept, dropped) =>
    rewriteBetaBody(body, kept, dropped),
  );
};

const parseCountTokensInner = (encodedBody: string): CountTokensInnerResult => {
  let inner: ReturnType<typeof parseJsonObject>;

  try {
    inner = parseJsonObject(
      Buffer.from(encodedBody, "base64").toString("utf8"),
    );
  } catch {
    return { refusal: "a count-tokens body that isn't JSON" };
  }

  if (inner.proto) {
    return { refusal: "an unexpected field (__proto__)" };
  }

  if (!inner.object.success) {
    return { refusal: "a count-tokens body that isn't a JSON object" };
  }

  return { data: inner.object.data };
};

const checkBedrockCountTokensInvoke = (
  encodedBody: string,
): BedrockBodyResult => {
  const inner = parseCountTokensInner(encodedBody);

  if (!inner.data) {
    return { refusal: inner.refusal, dropped: [] };
  }

  const fieldReason = anthropicBody(inner.data, BEDROCK_INVOKE_FIELDS);

  if (fieldReason) {
    return { refusal: fieldReason, dropped: [] };
  }

  const innerData = inner.data;

  return checkBedrockInvokeBetas(innerData, (kept, dropped) => ({
    dropped,
    rewritten: Buffer.from(
      JSON.stringify({
        input: {
          invokeModel: {
            body: Buffer.from(
              JSON.stringify({ ...innerData, anthropic_beta: kept }),
            ).toString("base64"),
          },
        },
      }),
    ),
  }));
};

const checkBedrockCountTokens = (
  body: Record<string, Json>,
  pathModel?: string,
): BedrockBodyResult => {
  const topField = unknownField(body, COUNT_TOKENS_TOP_FIELDS);

  if (topField) {
    return { refusal: `the field ${topField}`, dropped: [] };
  }

  const modelRefusal = checkBedrockModelId(body.modelId, pathModel);

  if (modelRefusal) {
    return { refusal: modelRefusal, dropped: [] };
  }

  const parsed = BedrockCountTokensBody.safeParse(body);

  if (!parsed.success) {
    return {
      refusal: "a count-tokens payload without a valid input",
      dropped: [],
    };
  }

  const { input } = parsed.data;

  if ("invokeModel" in input) {
    return checkBedrockCountTokensInvoke(input.invokeModel.body);
  }

  return { refusal: converseBody(input.converse, pathModel), dropped: [] };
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
  pathModel?: string,
): ModelRequestCheck & { betas?: Array<string>; body?: Buffer } => {
  const fromHeader = betaHeader?.split(",") ?? [];
  const header = checkBetas(fromHeader);
  if (header.refused) {
    return {
      refusal: `the anthropic-beta ${header.refused} turns on a feature the provider runs, which could reach hosts outside the run's egress allowlist`,
      dropped: header.dropped,
    };
  }
  let parsed: Record<string, Json> = {};
  if (body.length) {
    let result: ReturnType<typeof parseJsonObject>;
    try {
      result = parseJsonObject(body.toString("utf8"));
    } catch {
      return { refusal: "a body that isn't JSON", dropped: header.dropped };
    }
    if (result.proto) {
      return {
        refusal: "an unexpected field (__proto__)",
        dropped: header.dropped,
      };
    }
    if (!result.object.success) {
      return {
        refusal: "a body that isn't a JSON object",
        dropped: header.dropped,
      };
    }
    parsed = result.object.data;
  }
  let reason: string | undefined;
  let rewritten: Buffer | undefined;
  let dropped = header.dropped;
  switch (api) {
    case "anthropic-messages":
      reason = anthropicBody(parsed, ANTHROPIC_FIELDS);
      break;
    case "bedrock-invoke": {
      const checked = handleBedrockInvoke(parsed);
      reason = checked.refusal;
      dropped = [...dropped, ...checked.dropped];
      rewritten = checked.rewritten;
      break;
    }
    case "bedrock-converse":
      reason = converseBody(parsed, pathModel);
      break;
    case "bedrock-count-tokens": {
      const checked = checkBedrockCountTokens(parsed, pathModel);
      reason = checked.refusal;
      dropped = [...dropped, ...checked.dropped];
      rewritten = checked.rewritten;
      break;
    }
    case "openai-responses":
    case "openrouter-responses":
      if (parsed.background === true) {
        reason = "a background response, which outlives the run";
      } else {
        reason = openaiBody(
          parsed,
          RESPONSES_FIELDS,
          api === "openrouter-responses",
        );
      }
      break;
    case "openai-chat":
      reason = openaiBody(parsed, CHAT_FIELDS, false);
      break;
    case "openrouter-chat":
      reason = openaiBody(parsed, OPENROUTER_FIELDS, true);
      break;
    case "vertex-generate-content":
      reason = vertexBody(parsed);
      break;
    case "vertex-count-tokens":
      reason = vertexCountTokensBody(parsed);
      break;
  }
  if (reason) return { refusal: reason, dropped };
  return {
    dropped,
    ...(fromHeader.length ? { betas: header.kept } : {}),
    ...(rewritten ? { body: rewritten } : {}),
  };
};
