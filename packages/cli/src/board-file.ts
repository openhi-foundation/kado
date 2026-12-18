import {
  BoardName,
  BoardSettings,
  RepositoryName,
  RepositorySettings,
} from "@kado/protocol";
import type { AgentLoopSpec, HookPolicySpec } from "@kado/protocol";
import { parse } from "yaml";
import { z } from "zod";
import { compileWorkflowText } from "./workflow-check";

const FrontmatterObject = z.record(z.string(), z.unknown());

/**
 * A process file: YAML frontmatter for what Kado does, and markdown after
 * it that the agent reads. A board's file says how cards move:
 *
 *     ---
 *     columns:
 *       working: Doing
 *       review: Review
 *       blocked: Review   # optional: cards waiting on a person, labelled
 *     blockedLabel: blocked
 *     issues:
 *       sprint: current
 *     ---
 *     Notes for the agent.
 */
const parseProcessFile = <T>(
  kind: string,
  schema: z.ZodType<T>,
  text: string,
  transformFrontmatter?: (
    front: Record<string, unknown>,
  ) => Record<string, unknown>,
): T => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);

  if (!match) {
    throw new Error(`the ${kind} file must start with --- frontmatter ---`);
  }

  const frontResult = FrontmatterObject.safeParse(parse(match[1]) ?? {});

  if (!frontResult.success) {
    throw new Error(
      `the ${kind} file's frontmatter is not valid: ${frontResult.error.issues.map((i) => `${i.path.map(String).join(".") || "(top)"}: ${i.message}`).join("; ")}`,
    );
  }

  const front = transformFrontmatter
    ? transformFrontmatter(frontResult.data)
    : frontResult.data;

  const result = schema.safeParse({
    ...front,
    notes: match[2].trim(),
  });

  if (!result.success) {
    throw new Error(
      `the ${kind} file's frontmatter is not valid: ${result.error.issues.map((i) => `${i.path.map(String).join(".") || "(top)"}: ${i.message}`).join("; ")}`,
    );
  }

  return result.data;
};

export const parseBoardFile = (text: string): BoardSettings =>
  parseProcessFile("board", BoardSettings, text);

const compileRepositoryWorkflows = (
  front: Record<string, unknown>,
): Record<string, unknown> => {
  const compiledAgentLoop =
    typeof front.agentLoop === "string"
      ? compileWorkflowText(front.agentLoop, "loop", "frontmatter.agentLoop")
      : front.agentLoop;

  const compiledHookWorkflows = Array.isArray(front.hookWorkflows)
    ? front.hookWorkflows.map((entry: unknown, idx): unknown =>
        typeof entry === "string"
          ? compileWorkflowText(
              entry,
              "hooks",
              `frontmatter.hookWorkflows[${idx}]`,
            )
          : entry,
      )
    : front.hookWorkflows;

  return {
    ...front,
    ...(front.agentLoop !== undefined ? { agentLoop: compiledAgentLoop } : {}),
    ...(front.hookWorkflows !== undefined
      ? { hookWorkflows: compiledHookWorkflows }
      : {}),
  };
};

/**
 * A repository's process file: frontmatter for its base branch, branch
 * names and ready policy, and notes the agent reads for every task there.
 */
export const parseRepositoryFile = (text: string): RepositorySettings =>
  parseProcessFile(
    "repository",
    RepositorySettings,
    text,
    compileRepositoryWorkflows,
  );

const resolveField = <T>(
  clear: boolean | undefined,
  nextValue: T | undefined,
  fallbackValue: T | undefined,
): T | undefined => {
  if (clear) {
    return undefined;
  }

  return nextValue ?? fallbackValue;
};

/**
 * Immutably merges repository settings updates over existing settings,
 * enforcing mutual exclusion and validating the resulting `RepositorySettings`.
 */
export const mergeRepositorySettings = (input: {
  readonly existing?: RepositorySettings;
  readonly parsed?: RepositorySettings;
  readonly agentLoop?: AgentLoopSpec;
  readonly hookWorkflows?: ReadonlyArray<HookPolicySpec>;
  readonly clearAgentLoop?: boolean;
  readonly clearHookWorkflows?: boolean;
}): RepositorySettings => {
  if (input.agentLoop !== undefined && input.clearAgentLoop) {
    throw new Error("give --agent-loop or --clear-agent-loop, not both");
  }

  if (input.hookWorkflows?.length && input.clearHookWorkflows) {
    throw new Error("give --hook-workflow or --clear-hook-workflows, not both");
  }

  const base = { ...input.existing, ...input.parsed };
  const { agentLoop: _loop, hookWorkflows: _hooks, ...rest } = base;
  const agentLoop = resolveField(
    input.clearAgentLoop,
    input.agentLoop,
    base.agentLoop,
  );
  const hookWorkflows = resolveField(
    input.clearHookWorkflows,
    input.hookWorkflows?.length ? [...input.hookWorkflows] : undefined,
    base.hookWorkflows,
  );

  return RepositorySettings.parse({
    ...rest,
    ...(agentLoop !== undefined ? { agentLoop } : {}),
    ...(hookWorkflows !== undefined ? { hookWorkflows } : {}),
  });
};

export const splitRepository = (name: string): [string, string] => {
  RepositoryName.parse(name);
  const [owner, repo] = name.split("/");
  return [owner, repo];
};

export const splitBoard = (name: string): [string, string] => {
  BoardName.parse(name);
  const at = name.lastIndexOf("/");
  return [name.slice(0, at), name.slice(at + 1)];
};
