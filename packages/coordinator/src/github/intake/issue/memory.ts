import type { Intake } from "../context";
import type { RenderedMemory } from "../../../memory-provider";
import { memberCheck } from "../../members";
import { CoordinatorError } from "../../../errors";

/**
 * What the organization's memory tells an agent in a repository, and the
 * notes it came from. A provider that can't be read doesn't stop the work:
 * the agent is told so, and the provider has already marked its connection.
 */
export async function readMemory(
  ctx: Intake,
  owner: string,
  repository: string,
): Promise<RenderedMemory | undefined> {
  const memory = ctx.memory;

  if (!memory) {
    return undefined;
  }

  try {
    return memory.renderSourced
      ? await memory.renderSourced(owner, repository, memberCheck(ctx.app))
      : {
          text: await memory.render(owner, repository, memberCheck(ctx.app)),
          sources: [],
        };
  } catch (error) {
    if (!(error instanceof CoordinatorError)) {
      throw error;
    }

    ctx.log({
      msg: "kado.memory_unavailable",
      owner,
      error: error.message,
    });

    return {
      text: `## About this organization\n\nThe organization's notes couldn't be read right now (${error.code}), so this run has none.`,
      sources: [],
    };
  }
}

/** The organizations whose Figma token work in `owner` may use. */
export async function figmaOwners(
  ctx: Intake,
  owner: string,
): Promise<Array<string>> {
  const workspace = await linkedWorkspace(ctx, owner);

  return [
    owner.toLowerCase(),
    ...(workspace?.owners ?? []).filter((o) => o !== owner.toLowerCase()),
  ];
}

export async function linkedWorkspace(ctx: Intake, owner: string) {
  const link = await ctx.coordinator?.getOrgLink(owner.toLowerCase());

  const workspace = link
    ? await ctx.coordinator?.getSlackWorkspace(link.team)
    : undefined;

  return workspace;
}
