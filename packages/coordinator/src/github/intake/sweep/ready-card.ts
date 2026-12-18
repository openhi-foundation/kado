import type { ReadyCard } from "./ready-query";
import type { Issue, Repository } from "../webhook";
import type { ResolvedCard } from "./installations";
import type { Intake } from "../context";
import type { ReadyGroup } from "./sweep";
import { asked } from "../labels";
import { issueTask } from "../issue/task";
import { sameIgnoreCase, errorMessage } from "../../../substrate/utils/strings";
import { HELP_LABEL } from "../../fixes";
import { unclaimed } from "./claimed";
import { sweepRequester } from "./requester";
import { withConversation } from "../events/request-work";
import { reserve, roomFull } from "./capacity";

function readyIssue(card: ReadyCard): Issue {
  return {
    node_id: card.id,
    number: card.number,
    title: card.title,
    body: card.body,
    html_url: card.url,
    state: "open",
    ...(card.authorAssociation && {
      author_association: card.authorAssociation,
    }),
    ...(card.author && { user: { login: card.author.login } }),
    labels: card.labels.nodes,
    assignees: card.assignees.nodes,
    ...(card.issueType && { type: card.issueType }),
  };
}

function cardRepository(repo: ResolvedCard["card"]["repository"]): Repository {
  return {
    id: 0,
    name: repo.name,
    full_name: repo.nameWithOwner,
    default_branch: repo.defaultBranchRef?.name ?? "main",
    owner: {
      login: repo.owner.login,
      type: repo.owner.__typename ?? "Organization",
    },
  };
}

async function readyRequest(
  ctx: Intake,
  { card, installationId }: ResolvedCard,
  { label, movedAt }: ReadyGroup,
) {
  const issue = readyIssue(card);

  if (
    !asked(ctx, issue, label) ||
    card.labels.nodes.some((l) => sameIgnoreCase(l.name, HELP_LABEL)) ||
    !(await unclaimed(ctx, card.id, movedAt.get(card.id)))
  ) {
    return undefined;
  }

  const repository = cardRepository(card.repository);

  const requestedBy = await sweepRequester(ctx, {
    installationId,
    repository,
    card,
    label,
  });

  if (!requestedBy) {
    ctx.log({
      msg: "kado.ready_sweep_skipped",
      reason: "no member asked for it",
      contentId: card.id,
    });

    return undefined;
  }

  return { installationId, repository, issue, requestedBy };
}

async function startCard(ctx: Intake, entry: ResolvedCard, group: ReadyGroup) {
  const request = await readyRequest(ctx, entry, group);

  if (!request) {
    return;
  }

  const conversation = `github:${entry.card.id}`;
  const pointed = await ctx.store.taskForConversation(conversation);

  const drafted = await issueTask(ctx, {
    deliveryId: `ready-sweep:${entry.card.id}:${ctx.now()}`,
    ...request,
    trigger: "assigned",
  });

  const task = withConversation(drafted, { conversation, pointed });

  if (!task || (await ctx.api.claim(task))) {
    return;
  }

  group.tasks.push(task);
  reserve(
    group.started,
    group.key,
    entry.card.repository.owner.login.toLowerCase(),
  );
}

export async function sweepCard(
  ctx: Intake,
  entry: ResolvedCard | undefined,
  group: ReadyGroup,
) {
  if (!entry || entry.card.state !== "OPEN") {
    return;
  }

  const owner = entry.card.repository.owner.login;
  const key = owner.toLowerCase();

  if (!group.rooms.has(key)) {
    group.rooms.set(key, await ctx.store.pools.drinking(owner));
  }

  if (roomFull(group, key)) {
    return;
  }

  return attemptCard(ctx, entry, group);
}

async function attemptCard(
  ctx: Intake,
  entry: ResolvedCard,
  group: ReadyGroup,
) {
  try {
    await startCard(ctx, entry, group);
  } catch (error) {
    ctx.log({
      msg: "kado.ready_sweep_card_failed",
      contentId: entry.card.id,
      error: errorMessage(error),
    });
  }
}
