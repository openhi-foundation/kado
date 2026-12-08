import {
  BoardName,
  BoardSettings,
  RepositoryName,
  RepositorySettings,
} from "@kado/protocol";
import { parse } from "yaml";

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
interface Schema<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: {
          issues: ReadonlyArray<{
            path: ReadonlyArray<PropertyKey>;
            message: string;
          }>;
        };
      };
}

const parseProcessFile = <T>(
  kind: string,
  schema: Schema<T>,
  text: string,
): T => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) {
    throw new Error(`the ${kind} file must start with --- frontmatter ---`);
  }
  const front = (parse(match[1]) ?? {}) as Record<string, unknown>;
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

/**
 * A repository's process file: frontmatter for its base branch, branch
 * names and ready policy, and notes the agent reads for every task there.
 */
export const parseRepositoryFile = (text: string): RepositorySettings =>
  parseProcessFile("repository", RepositorySettings, text);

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
