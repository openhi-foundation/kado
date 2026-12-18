import { conversationOf } from "../../../assistant/assistant";
import { resolveRepository } from "./repository";
import type { SlackContext } from "../context";
import type { RoutedRequest } from "../start";
import { turn } from "../conversation/turn";
import { workTask } from "./task";
import type { GitHubApp } from "../../../github/app";
import { namedIssue } from "../text";
import type { SlackRequest } from "../identify";
import { replyOnce } from "../identify";

type Repository = NonNullable<Awaited<ReturnType<typeof resolveRepository>>>;

export async function startWork(ctx: SlackContext, request: RoutedRequest) {
  const repository = await resolveRepository(ctx, request);

  if (!repository) {
    return undefined;
  }

  const target = await issueTarget(repository, request);
  const issue = await issueFor(request.text, target);

  if (issue && (await watchExisting(ctx, request, { ...target, issue }))) {
    return undefined;
  }

  return startTarget(ctx, request, { ...target, issue });
}

function startTarget(ctx: SlackContext, request: RoutedRequest, target: Work) {
  const { owner, repo, issue } = target;
  const { routed } = request;

  // Taken on like a teammate would: through a ticket, opened first when
  // there isn't one, so the board and GitHub follow the work.
  if (ctx.helper) {
    return turn(ctx, request, {
      helper: ctx.helper,
      work: {
        repository: `${owner}/${repo}`,
        ...(issue && { issue: issue.number }),
        ...(routed.role && { role: routed.role }),
      },
    });
  }

  return workTask(ctx, request, target);
}

export type Work = Target & { issue?: Issue };

type Target = Repository & {
  installationId: Awaited<ReturnType<GitHubApp["installationFor"]>>;
  conversation: string;
};

async function issueFor(
  text: string,
  { owner, repo, github, installationId }: Target,
) {
  const issueNumber = namedIssue(text, owner, repo);

  if (issueNumber) {
    const found = await github
      .request<{
        number: number;
        node_id: string;
        title: string;
        body?: string;
        html_url: string;
        pull_request?: unknown;
      }>(
        installationId,
        "GET",
        `/repos/${owner}/${repo}/issues/${issueNumber}`,
        undefined,
        repo,
      )
      .catch(() => undefined);

    return found && !found.pull_request ? found : undefined;
  }

  return undefined;
}

export type Issue = NonNullable<Awaited<ReturnType<typeof issueFor>>>;

async function watchExisting(
  ctx: SlackContext,
  { thread, envelope }: SlackRequest,
  { owner, repo, conversation, issue: found }: Target & { issue: Issue },
) {
  const open = await ctx.coordinator.openTask(`github:${found.node_id}`);

  if (open) {
    await ctx.coordinator.putConversation(conversation, open.task.taskId);
    await ctx.coordinator.watchIssue(found.node_id, thread);
    await replyOnce(
      ctx,
      { thread, envelope },
      `I'm already working on <${found.html_url}|${owner}/${repo}#${found.number}>. I'll say here when this run ends, and replies here reach it.`,
    );

    return true;
  }

  return false;
}

async function issueTarget(repository: Repository, request: SlackRequest) {
  const { owner, github } = repository;
  const { thread } = request;
  const installationId = await github.installationFor(owner);
  const conversation = conversationOf(thread);

  // Work on a named issue as that issue: one task for it, whether it was
  // asked for here or on GitHub.
  return { ...repository, installationId, conversation };
}
