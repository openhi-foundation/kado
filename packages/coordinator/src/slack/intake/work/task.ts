import { SLACK_SOURCE } from "../context";
import type { Work, Issue } from "./issue";
import type { SlackContext } from "../context";
import type { RoutedRequest } from "../start";
import type { CreateTaskInput } from "../../../coordinator";
import {
  requestedAgent,
  SELF_CHECK,
  gateGuidance,
} from "../../../github/integration";
import { capTier } from "@kado/protocol";
import { preferredName } from "../membership";
import type { SlackRequest } from "../identify";

async function settings(
  ctx: SlackContext,
  { owner, repo, github, installationId }: Work,
) {
  const conventions = (await ctx.coordinator.getRepository(`${owner}/${repo}`))
    ?.settings;

  const defaultBranch =
    conventions?.base ??
    (
      await github.request<{ default_branch: string }>(
        installationId,
        "GET",
        `/repos/${owner}/${repo}`,
        undefined,
        repo,
      )
    ).default_branch;

  return { conventions, defaultBranch };
}

type Details = Work & Awaited<ReturnType<typeof settings>> & { name: string };

export async function workTask(
  ctx: SlackContext,
  request: RoutedRequest,
  target: Work,
): Promise<CreateTaskInput> {
  const { user, routed } = request;
  const { owner } = target;

  const details = {
    ...target,
    ...(await settings(ctx, target)),
    name: preferredName(user) ?? "a member",
  };

  const role = await machineRole(ctx, owner, routed.role);

  return {
    ...taskFields(request, details),
    ...(routed.model && { model: routed.model }),
    ...(role && { role }),
  };
}

function taskFields(request: RoutedRequest, details: Details) {
  const { routed, text } = request;
  const { owner, repo, issue, conventions, defaultBranch } = details;

  return {
    source: sourceFor(request, details),
    title: issue?.title ?? text.split("\n")[0].slice(0, 80),
    instructions: instructionsFor(text, details),
    repository: `${owner}/${repo}`,
    baseRef: defaultBranch,
    agentProfile: requestedAgent(text),
    tier: capTier(routed.tier, conventions?.maxTier),
  };
}

function sourceFor(
  request: SlackRequest,
  details: Details,
): CreateTaskInput["source"] {
  const { conventions } = details;

  return {
    kind: SLACK_SOURCE,
    deliveryId: request.envelope.deliveryId,
    context: taskContext(request, details),
    ...(conventions?.types && { branchTypes: conventions.types }),
    ...(conventions?.checks && { checks: conventions.checks }),
  };
}

function taskContext(
  { team, thread, user, login }: SlackRequest,
  {
    issue,
    conversation,
    name,
    installationId,
    owner,
    repo,
    defaultBranch,
    conventions,
  }: Details,
) {
  return {
    team,
    channel: thread.channel,
    threadTs: thread.threadTs,
    conversation,
    ...(issue && { issueNumber: issue.number, issueNodeId: issue.node_id }),
    slackUser: user.id,
    ...(login && { requestedBy: login }),
    requestedIn: `in Slack by ${name}`,
    installationId,
    owner,
    repo,
    defaultBranch,
    ...(conventions && {
      branchTemplate: conventions.branch,
    }),
  };
}

function instructionsFor(
  text: string,
  { owner, repo, issue, name, conventions }: Details,
) {
  return [
    ...issueLines(issue, owner, repo),
    `Slack request for ${owner}/${repo} from ${name}:`,
    "",
    text,
    "",
    SELF_CHECK,
    "",
    gateGuidance(conventions?.gate),
    ...(conventions?.notes.trim()
      ? ["", "## Repository conventions", "", conventions.notes.trim()]
      : []),
  ].join("\n");
}

async function machineRole(ctx: SlackContext, owner: string, name?: string) {
  const role = name ? await ctx.coordinator.roleFor(owner, name) : undefined;

  return role?.machine ? role : undefined;
}

function issueLines(issue: Issue | undefined, owner: string, repo: string) {
  return issue
    ? [
        `GitHub issue ${owner}/${repo}#${issue.number}: ${issue.title}`,
        "",
        issue.body?.trim() || "(no description)",
        "",
      ]
    : [];
}
