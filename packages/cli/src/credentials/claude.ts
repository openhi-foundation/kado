import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { LoginDeps } from "../platform/types";

/** Ignore unrelated Claude Code fields, including the refresh token. */
const ClaudeCredentials = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    expiresAt: z.number().optional(),
  }),
});

export type ClaudeLogin = Readonly<
  z.infer<typeof ClaudeCredentials>["claudeAiOauth"]
>;

export const parseClaudeLogin = (text: string): ClaudeLogin | undefined => {
  try {
    return ClaudeCredentials.parse(JSON.parse(text)).claudeAiOauth;
  } catch {
    // Unreadable or invalid credentials must not be forwarded.
    return undefined;
  }
};

export const fileLogin = async (
  { home = homedir(), readText = (path) => readFile(path, "utf8") }: LoginDeps,
  joinPath = join,
) => {
  const file = await readText(
    joinPath(home, ".claude", ".credentials.json"),
  ).catch(() => undefined);

  return file ? parseClaudeLogin(file) : undefined;
};
