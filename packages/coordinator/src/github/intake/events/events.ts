import type { Intake } from "../context";
import type { WebhookPayload, Repository } from "../webhook";
import { unlessUnsupported } from "../../../memory-provider";

export async function onOrganization(ctx: Intake, body: WebhookPayload) {
  const org = body.organization?.login;
  const login = memberLogin(body);

  if (body.action === "member_removed" && org && login) {
    await forgetMember(ctx, org, login);
  }
}

async function forgetMember(ctx: Intake, org: string, login: string) {
  const { memory } = ctx;

  if (!ctx.app.serves(org) || !memory) {
    return;
  }

  const removed = await unlessUnsupported(() => memory.forget(org, login), 0);

  ctx.log({ msg: "kado.member_forgotten", owner: org, removed });
}

/**
 * A repository renamed, or moved to another account (a person's
 * repositories into their new organization, say): Kado's settings, PRs,
 * channel defaults and unfinished work for it follow.
 */
export async function onRepository(ctx: Intake, body: WebhookPayload) {
  const repository = body.repository;

  if (!repository || !ctx.coordinator) {
    return;
  }

  const from = previousName(body, repository);

  if (!from) {
    return;
  }

  const moved = await ctx.coordinator.moveRepository(
    from,
    repository.full_name,
  );

  ctx.log({
    msg: "kado.repository_moved",
    from,
    to: repository.full_name,
    moved,
  });
}

/** A card with workflow runs entered a column: carry on from its step. */
export async function enteredStage(
  ctx: Intake,
  contentId: string,
  board: string,
) {
  if (!ctx.workflows || !ctx.boards) {
    return;
  }

  // The latest run: runsOf is oldest first.
  const last = (await ctx.workflows.runsOf(contentId)).at(-1);

  if (!last?.surface) {
    return;
  }

  const card = {
    card: contentId,
    surface: last.surface,
    // The workflow the card runs, whoever picked it.
    labels: [`workflow:${last.workflow.name}`],
  };

  const places = await ctx.boards.workflowPlaces(contentId);

  return notifyColumn(
    ctx.workflows,
    card,
    places.filter((p) => p.board === board),
  );
}

async function notifyColumn(
  workflows: NonNullable<Intake["workflows"]>,
  card: Parameters<typeof workflows.onColumn>[0],
  places: Awaited<ReturnType<Intake["projects"]["workflowPlaces"]>>,
) {
  for (const place of places) {
    await workflows.onColumn(card, place);
  }
}

function previousName(
  { action, changes }: WebhookPayload,
  repository: Repository,
) {
  if (action === "renamed") {
    const name = renamedFrom(changes);

    return name ? `${repository.owner.login}/${name}` : undefined;
  }

  return action === "transferred"
    ? transferredName(changes, repository)
    : undefined;
}

function transferredName(
  changes: WebhookPayload["changes"],
  repository: Repository,
) {
  const from = changes?.owner?.from;
  const owner = previousOwner(from);

  return owner ? `${owner}/${repository.name}` : undefined;
}

function memberLogin(body: WebhookPayload) {
  return body.membership?.user?.login;
}

function renamedFrom(changes: WebhookPayload["changes"]) {
  return changes?.repository?.name?.from;
}

function previousOwner(
  from: NonNullable<NonNullable<WebhookPayload["changes"]>["owner"]>["from"],
) {
  if (!from) {
    return undefined;
  }

  return from.organization?.login ?? from.user?.login;
}
