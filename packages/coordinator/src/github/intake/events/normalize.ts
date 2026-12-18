import { onProject } from "./project";
import type { IngressEnvelope } from "../../../ingress";
import { GitHubEnvelopePayloadSchema } from "../webhook";
import type { WebhookPayload, WireGitHubEnvelopePayload } from "../webhook";
import type { Intake } from "../context";
import { onRepository, onOrganization } from "./events";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { review } from "../conversation/review";
import { onIssue } from "./issue-event";
import type { CreateTaskInput } from "../../../coordinator";
import { CoordinatorError } from "../../../errors";

function githubPayload(
  value: IngressEnvelope["payload"],
): WireGitHubEnvelopePayload | undefined {
  const result = GitHubEnvelopePayloadSchema.safeParse(value);

  return result.success ? result.data : undefined;
}

function closingNumber({ event, body }: WireGitHubEnvelopePayload) {
  if (event === "issues") {
    return body.issue?.number;
  }

  return event === "pull_request" ? body.pull_request?.number : undefined;
}

async function onClose(ctx: Intake, payload: WireGitHubEnvelopePayload) {
  const { repository } = payload.body;

  if (!repository) {
    return;
  }

  const closed = closingNumber(payload);

  if (closed && ctx.app.serves(repository.owner.login)) {
    await ctx.waits?.onClosed(
      `${repository.owner.login}/${repository.name}#${closed}`.toLowerCase(),
    );
  }
}

const pullEvents = new Set([
  "check_suite",
  "check_run",
  "status",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
]);

function requestedReview(
  ctx: Intake,
  { event, body }: WireGitHubEnvelopePayload,
) {
  const reviewer = body.requested_reviewer;

  return (
    event === "pull_request" &&
    body.action === "review_requested" &&
    reviewer &&
    [ctx.app.accountLogin, ctx.app.botLogin].some((login) =>
      sameIgnoreCase(login, reviewer.login),
    )
  );
}

function reviewRequest(
  ctx: Intake,
  { repository, installation, sender, pull_request: pull }: WebhookPayload,
) {
  if (!pull || !repository || !installation || !sender) {
    return undefined;
  }

  return servedReview(ctx, {
    repository,
    installationId: installation.id,
    number: pull.number,
    requestedBy: sender.login,
  });
}

function servedReview(
  ctx: Intake,
  request: Omit<Parameters<typeof review>[1], "deliveryId">,
) {
  const { repository } = request;

  if (!ctx.app.servesRepository(repository.owner.login, repository.name)) {
    return undefined;
  }

  return request;
}

async function onPull(
  ctx: Intake,
  payload: WireGitHubEnvelopePayload,
  deliveryId: string,
) {
  const { body } = payload;
  const request = requestedReview(ctx, payload) && reviewRequest(ctx, body);

  if (request) {
    return review(ctx, { ...request, deliveryId });
  }

  await notifyPull(ctx, payload);

  return undefined;
}

async function notifyPull(
  ctx: Intake,
  { event, body }: WireGitHubEnvelopePayload,
) {
  const owner = body.repository?.owner.login;

  if (owner && ctx.app.serves(owner)) {
    await ctx.pulls?.onEvent(event, body);
  }
}

async function dispatch(
  ctx: Intake,
  payload: WireGitHubEnvelopePayload,
  deliveryId: string,
) {
  const { event, body } = payload;

  if (body.action === "closed") {
    await onClose(ctx, payload);
  }

  if (event === "repository") {
    await onRepository(ctx, body);

    return undefined;
  }

  if (pullEvents.has(event)) {
    return onPull(ctx, payload, deliveryId);
  }

  return onIssue(ctx, payload, deliveryId);
}

export async function normalize(
  ctx: Intake,
  { payload, deliveryId }: IngressEnvelope,
): Promise<CreateTaskInput | undefined> {
  const github = githubPayload(payload);

  if (!github) {
    throw new CoordinatorError("bad_request", "invalid GitHub event payload");
  }

  if (github.event === "projects_v2_item") {
    return onProject(ctx, github.body, deliveryId);
  }

  if (github.event === "organization") {
    await onOrganization(ctx, github.body);

    return undefined;
  }

  return dispatch(ctx, github, deliveryId);
}
