import type { SlackContext } from "../context";
import type { SlackRequest } from "../identify";
import { replyOnce } from "../identify";
import { allowed } from "../membership";
import type { GitHubApp } from "../../../github/app";
import { namedRepositories } from "../text";
import type { SlackWorkspaceRecord } from "../../../coordinator";

export async function resolveRepository(
  ctx: SlackContext,
  request: SlackRequest,
) {
  const github = ctx.github;

  if (!github) {
    await replyOnce(ctx, request, "GitHub isn't connected to Kado yet.");

    return undefined;
  }

  const repository = await repositoryFor(ctx, request, github);

  if ("reply" in repository) {
    await replyOnce(ctx, request, repository.reply);

    return undefined;
  }

  return authorizeWork(ctx, request, { ...repository, github });
}

async function authorizeWork(
  ctx: SlackContext,
  request: SlackRequest,
  repository: RepositoryName & { github: GitHubApp },
) {
  const { text, login } = request;

  if (!text) {
    await replyOnce(
      ctx,
      request,
      "What should I do? Mention me with the request, and name the repository as owner/repo unless this channel has a default.",
    );

    return undefined;
  }

  if (login && !(await allowed(ctx, { ...repository, login }, "write"))) {
    await replyOnce(
      ctx,
      request,
      `You don't have write access to ${repository.owner}/${repository.repo} on GitHub, so I can't work on it for you.`,
    );

    return undefined;
  }

  const { owner, repo, github } = repository;

  return { owner, repo, github };
}

/**
 * The repository a request is for: one it names that the workspace may
 * direct, else the channel's default. Anything else gets a reply instead.
 */
async function repositoryFor(
  ctx: SlackContext,
  { workspace, event: { channel }, text }: SlackRequest,
  github: GitHubApp,
): Promise<Selection> {
  const servedOwner = (owner: string) =>
    workspace.owners.includes(owner.toLowerCase());

  const named = namedRepositories(text);
  const pick = named.find((r) => servedOwner(r.owner));

  if (pick) {
    return github.servesRepository(pick.owner, pick.repo)
      ? pick
      : { reply: `I can't work on ${pick.owner}/${pick.repo}.` };
  }

  const linked = named.find((r) => r.linked);

  if (linked) {
    return {
      reply: `I can't work on ${linked.owner}/${linked.repo} from here.`,
    };
  }

  return channelDefault(ctx, github, { workspace, channel });
}

async function channelDefault(
  ctx: SlackContext,
  github: GitHubApp,
  { workspace, channel }: { workspace: SlackWorkspaceRecord; channel: string },
): Promise<Selection> {
  const fallback = await ctx.coordinator.getSlackChannel(
    workspace.team,
    channel,
  );

  if (fallback) {
    const [owner, repo] = fallback.repository.split("/");

    if (
      workspace.owners.includes(owner.toLowerCase()) &&
      github.servesRepository(owner, repo)
    ) {
      return { owner, repo };
    }
  }

  return {
    reply:
      "Which repository? Name it as owner/repo, or ask whoever runs Kado to set a default for this channel.",
  };
}

type RepositoryName = Pick<
  ReturnType<typeof namedRepositories>[number],
  "owner" | "repo"
>;

type Selection = RepositoryName | { reply: string };
