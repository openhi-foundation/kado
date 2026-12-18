import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import type { KadoOrgScope } from "../../../kado-orgs";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import type { RepositoryRecord } from "../../../substrate/types/common";
import { tryReadSlackChannel } from "../../../substrate/types/readers";
import type { SlackChannelRecord } from "../../../substrate/types/slack";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { getSlackWorkspace } from "../slack/workspaces";
import { moveActiveAssignmentsAndTasks, movePullRequests } from "./move-work";
import {
  getRepository,
  listRepositories,
  putRepository,
  removeRepository,
} from "./store";

const sameTenantScope = (
  a: KadoOrgScope | undefined,
  b: KadoOrgScope | undefined,
): boolean => Boolean(a && b && a.seeded === b.seeded && a.id === b.id);

const filterRelatedMatches = async (
  ctx: CoordinatorContext,
  repos: ReadonlyArray<RepositoryRecord>,
  toOwner: string,
): Promise<Array<RepositoryRecord>> => {
  if (!toOwner || repos.length === 0) {
    return [];
  }

  const owners = [...new Set(repos.map((r) => orgOf(r.name)))];

  const [toScope, ...ownerScopes] = await Promise.all([
    ctx.kadoOrgs.kadoOrgFor({ githubOwner: toOwner }),
    ...owners.map((githubOwner) => ctx.kadoOrgs.kadoOrgFor({ githubOwner })),
  ]);

  const byOwner = new Map(
    owners.map((owner, index) => [owner, ownerScopes[index]]),
  );

  return repos.filter((other) =>
    sameTenantScope(toScope, byOwner.get(orgOf(other.name))),
  );
};

const workspaceOwns = async (
  ctx: CoordinatorContext,
  channels: ReadonlyArray<SlackChannelRecord>,
  toOwner: string,
): Promise<Array<SlackChannelRecord>> => {
  if (!toOwner || channels.length === 0) {
    return [];
  }

  const teams = [...new Set(channels.map((c) => c.team))];

  const workspaces = await Promise.all(
    teams.map((team) => getSlackWorkspace(ctx, team)),
  );

  const allowed = new Set(
    teams.filter((_, index) =>
      workspaces[index]?.owners.some((o) => sameIgnoreCase(o, toOwner)),
    ),
  );

  return channels.filter((channel) => allowed.has(channel.team));
};

const moveRepositorySettings = async (
  ctx: CoordinatorContext,
  from: string,
  to: string,
): Promise<number> => {
  const settings = await getRepository(ctx, from);

  if (!settings) {
    return 0;
  }

  if (!(await getRepository(ctx, to))) {
    await putRepository(ctx, to, settings.settings);
  }

  if (!sameIgnoreCase(from, to)) {
    await removeRepository(ctx, from);
  }

  return 1;
};

const moveRelatedRepositories = async (
  ctx: CoordinatorContext,
  from: string,
  to: string,
): Promise<number> => {
  const candidates = (await listRepositories(ctx)).filter((other) =>
    (other.settings.related ?? []).some((r) =>
      sameIgnoreCase(r.repository, from),
    ),
  );

  const matches = await filterRelatedMatches(ctx, candidates, orgOf(to));

  await Promise.all(
    matches.map((other) =>
      putRepository(ctx, other.name, {
        ...other.settings,
        related: (other.settings.related ?? []).map((r) =>
          sameIgnoreCase(r.repository, from) ? { ...r, repository: to } : r,
        ),
      }),
    ),
  );

  return matches.length;
};

const moveSlackChannels = async (
  ctx: CoordinatorContext,
  from: string,
  to: string,
): Promise<number> => {
  const candidates = (await scanType(ctx, "slack_channel"))
    .map(tryReadSlackChannel)
    .filter((c): c is NonNullable<typeof c> =>
      Boolean(c && sameIgnoreCase(c.repository, from)),
    );

  const channels = await workspaceOwns(ctx, candidates, orgOf(to));

  await Promise.all(
    channels.map((channel) =>
      ctx.client.send(
        new PutCommand({
          TableName: ctx.tableName,
          Item: {
            ...key.slackChannel(channel.team, channel.channel),
            type: "slack_channel",
            ...channel,
            repository: to,
            updatedAt: ctx.now().toISOString(),
          },
        }),
      ),
    ),
  );

  return channels.length;
};

export const moveRepository = async (
  ctx: CoordinatorContext,
  from: string,
  to: string,
): Promise<number> => {
  if (from === to) {
    return 0;
  }

  return (
    (await moveRepositorySettings(ctx, from, to)) +
    (await moveRelatedRepositories(ctx, from, to)) +
    (await movePullRequests(ctx, from, to)) +
    (await moveSlackChannels(ctx, from, to)) +
    (await moveActiveAssignmentsAndTasks(ctx, from, to))
  );
};
