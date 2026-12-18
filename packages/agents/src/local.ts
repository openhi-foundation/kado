import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A model served on this machine (Ollama, Unsloth, LM Studio, vLLM) for
 * local runs. `api` says what the server speaks: OpenAI's API, which
 * OpenCode uses, or Anthropic's, which Claude Code uses.
 */
export interface LocalModel {
  /** Such as http://localhost:11434/v1 for Ollama. */
  readonly baseUrl: string;
  readonly model: string;
  readonly api?: "openai" | "anthropic";
  /** A key the server wants, if any; local servers usually want none. */
  readonly apiKey?: string;
}

/** The provider name Kado gives a local server in OpenCode's config. */
export const LOCAL_PROVIDER = "kado-local";

/** OpenCode V2 config for a local OpenAI-compatible server, with that model as the default. */
export const openCodeLocalConfig = (local: LocalModel) => ({
  $schema: "https://opencode.ai/config.json",
  providers: {
    [LOCAL_PROVIDER]: {
      package: "@opencode/ai/providers/openai-compatible",
      name: "Kado local model",
      settings: {
        baseURL: local.baseUrl.replace(/\/+$/, ""),
        ...(local.apiKey ? { apiKey: local.apiKey } : {}),
      },
      models: {
        [local.model]: {
          name: local.model,
          capabilities: { tools: true },
        },
      },
    },
  },
  model: `${LOCAL_PROVIDER}/${local.model}`,
});

/**
 * Write OpenCode's local config into the run's scratch folder (a temporary
 * one without), and return the environment that points OpenCode at it.
 */
export const writeOpenCodeLocalConfig = async (
  local: LocalModel,
  scratchDir?: string,
): Promise<{ path: string; env: Record<string, string> }> => {
  const dir = scratchDir
    ? join(scratchDir, "opencode")
    : await mkdtemp(join(tmpdir(), "kado-opencode-"));
  await mkdir(dir, { recursive: true });
  const path = join(dir, "opencode.json");
  await writeFile(path, JSON.stringify(openCodeLocalConfig(local), null, 2));
  return { path, env: { OPENCODE_CONFIG: path } };
};

/**
 * Claude Code's environment for an Anthropic-compatible local server, such
 * as Unsloth's `unsloth start claude`. Claude Code wants some key; a local
 * server ignores it.
 */
export const claudeLocalEnv = (local: LocalModel): Record<string, string> => ({
  ANTHROPIC_BASE_URL: local.baseUrl.replace(/\/+$/, ""),
  ANTHROPIC_MODEL: local.model,
  ANTHROPIC_SMALL_FAST_MODEL: local.model,
  ANTHROPIC_AUTH_TOKEN: local.apiKey ?? "local",
});
