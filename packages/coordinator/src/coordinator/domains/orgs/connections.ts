import type {
  Connection,
  ConnectionProvider,
  ConnectRequest,
  FigmaWriteScope,
  MigrationReport,
} from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { kadoOrgId } from "./accounts";
import { linkWorkspace, unlinkWorkspace } from "./workspace-links";

const linkScopeWorkspaces = async (
  ctx: CoordinatorContext,
  args: {
    readonly githubOrgs: ReadonlyArray<string>;
    readonly team: string;
    readonly linkedBy: string;
  },
): Promise<void> => {
  for (const org of args.githubOrgs) {
    await linkWorkspace(ctx, {
      org,
      team: args.team,
      linkedBy: args.linkedBy,
    });
  }
};

export const connectKadoOrg = async (
  ctx: CoordinatorContext,
  input: {
    readonly ref: string;
    readonly request: ConnectRequest;
    readonly by: string;
  },
): Promise<Connection> => {
  const id = await kadoOrgId(ctx, input.ref);
  const connection = await ctx.kadoOrgs.connect(id, input.request, input.by);
  const scope = await ctx.kadoOrgs.kadoOrgFor({ id });

  const linkSlack =
    scope.slackTeam &&
    (input.request.provider === "github" || input.request.provider === "slack");

  if (linkSlack && scope.slackTeam) {
    await linkScopeWorkspaces(ctx, {
      githubOrgs: scope.githubOrgs,
      team: scope.slackTeam,
      linkedBy: input.by,
    });
  }

  ctx.roles.forget(scope.pk);

  return connection;
};

export const setFigmaWrite = async (
  ctx: CoordinatorContext,
  input: {
    readonly ref: string;
    readonly scope: FigmaWriteScope | null;
    readonly by: string;
  },
): Promise<Connection> => {
  const id = await kadoOrgId(ctx, input.ref);

  const figma = (await ctx.kadoOrgs.connections(id)).find(
    (c) => c.provider === "figma" && c.status === "active",
  );

  if (!figma) {
    throw new CoordinatorError(
      "bad_request",
      `${id} has no Figma connection; an owner adds one with \`kado org figma ${id}\` first`,
    );
  }

  return connectKadoOrg(ctx, {
    ref: id,
    request: {
      provider: "figma",
      accountId: figma.accountId,
      figmaWrite: input.scope,
    },
    by: input.by,
  });
};

export const disconnectKadoOrg = async (
  ctx: CoordinatorContext,
  input: {
    readonly ref: string;
    readonly provider: ConnectionProvider;
    readonly account: string;
  },
): Promise<void> => {
  const id = await kadoOrgId(ctx, input.ref);
  const before = await ctx.kadoOrgs.kadoOrgFor({ id });

  await ctx.kadoOrgs.disconnect(id, input.provider, input.account);

  if (input.provider === "github" && before.slackTeam) {
    await unlinkWorkspace(ctx, input.account, before.slackTeam);
  }

  ctx.roles.forget(before.pk);
};

export const migrateKadoOrgs = async (
  ctx: CoordinatorContext,
  apply: boolean,
): Promise<MigrationReport> => {
  const report = await ctx.kadoOrgs.migrate(apply);

  if (apply) {
    ctx.roles.clear();
  }

  return report;
};
