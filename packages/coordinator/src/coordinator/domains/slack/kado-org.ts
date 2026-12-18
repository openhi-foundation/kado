import { CoordinatorError } from "../../../errors";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { getSlackWorkspace } from "./workspaces";

const connectGithubOwnerBestEffort = async (
  ctx: CoordinatorContext,
  args: {
    readonly orgId: string;
    readonly accountId: string;
    readonly linkedBy: string;
  },
): Promise<void> => {
  try {
    await ctx.kadoOrgs.connect(
      args.orgId,
      { provider: "github", accountId: args.accountId },
      args.linkedBy,
    );
  } catch (error) {
    if (!(error instanceof CoordinatorError)) {
      throw error;
    }
  }
};

const connectRemainingWorkspaceOwners = async (
  ctx: CoordinatorContext,
  args: {
    readonly orgId: string;
    readonly owners: ReadonlyArray<string>;
    readonly primaryOrg: string;
    readonly linkedBy: string;
  },
): Promise<void> => {
  const otherOwners = args.owners.filter(
    (owner) => !sameIgnoreCase(owner, args.primaryOrg),
  );

  await Promise.all(
    otherOwners.map((accountId) =>
      connectGithubOwnerBestEffort(ctx, {
        orgId: args.orgId,
        accountId,
        linkedBy: args.linkedBy,
      }),
    ),
  );
};

const teamKadoOrgSeed = (
  workspace: Awaited<ReturnType<typeof getSlackWorkspace>>,
  input: { readonly team: string; readonly org: string },
) => {
  const fallback = [input.org, `slack-${input.team}`];

  if (!workspace) {
    return {
      name: input.org.toLowerCase(),
      candidates: fallback,
      owners: [],
    };
  }

  return {
    name: workspace.name ?? input.org.toLowerCase(),
    candidates: workspace.name ? [workspace.name, ...fallback] : fallback,
    owners: workspace.owners,
  };
};

const createTeamKadoOrg = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly org: string;
    readonly linkedBy: string;
  },
): Promise<string> => {
  const workspace = await getSlackWorkspace(ctx, input.team);
  const seed = teamKadoOrgSeed(workspace, input);
  const created = await ctx.kadoOrgs.createUnique(seed.candidates, seed.name);

  await ctx.kadoOrgs.connect(
    created.id,
    { provider: "slack", accountId: input.team },
    input.linkedBy,
  );

  await connectRemainingWorkspaceOwners(ctx, {
    orgId: created.id,
    owners: seed.owners,
    primaryOrg: input.org,
    linkedBy: input.linkedBy,
  });

  return created.id;
};

export const ensureTeamKadoOrg = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly org: string;
    readonly linkedBy: string;
  },
): Promise<string> => {
  const existing = (await ctx.kadoOrgs.kadoOrgFor({ slackTeam: input.team }))
    ?.id;

  return existing ?? createTeamKadoOrg(ctx, input);
};
