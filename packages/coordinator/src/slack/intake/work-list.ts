import type { SlackContext } from "./context";
import type { SlackWorkspaceRecord } from "../../coordinator";
import { isTerminal } from "@kado/protocol";
import { allowed } from "./membership";

/**
 * Current and queued work, for this workspace's owners only, and only on
 * repositories the person asking can see.
 */
export async function workList(
  ctx: SlackContext,
  workspace: SlackWorkspaceRecord,
  login?: string,
): Promise<string> {
  const candidates = (await ctx.coordinator.listAssignments())
    .filter((a) => !isTerminal(a.state))
    .filter((a) =>
      workspace.owners.includes(a.repository.split("/")[0].toLowerCase()),
    );

  const visible = new Map<string, boolean>();

  for (const repository of new Set(candidates.map((a) => a.repository))) {
    visible.set(repository, await visibleTo(ctx, repository, login));
  }

  const mine = candidates
    .filter((a) => visible.get(a.repository))
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));

  if (mine.length === 0) {
    return "Nothing right now.";
  }

  const lines = mine.slice(0, 20).map((a) => {
    const state = a.state === "queued" ? "queued" : "working on it";
    const link = a.source.link ? ` (<${a.source.link}|request>)` : "";

    return `• *${a.repository}*: ${a.title} (${state})${link}`;
  });

  if (mine.length > 20) {
    lines.push(`…and ${mine.length - 20} more.`);
  }

  return lines.join("\n");
}

async function visibleTo(
  ctx: SlackContext,
  repository: string,
  login?: string,
) {
  const [owner, repo] = repository.split("/");

  return !login || allowed(ctx, { owner, repo, login }, "read");
}
