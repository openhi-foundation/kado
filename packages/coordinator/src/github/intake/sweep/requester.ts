import type { Intake } from "../context";
import { normalizeLogin } from "../../../checkins/pm";
import type { ReadyCard } from "./ready-query";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import type { Repository } from "../webhook";

/** Whether a login is Kado's own (GraphQL names its bot without "[bot]"). */
export function kadoOwn(ctx: Intake, login: string | undefined): boolean {
  if (!login) {
    return false;
  }

  const normalized = normalizeLogin(login);

  return [ctx.app.accountLogin, ctx.app.botLogin].some(
    (own) => normalizeLogin(own) === normalized,
  );
}

type TimelineEntry = NonNullable<ReadyCard["timelineItems"]>["nodes"][number];

function requested(ctx: Intake, n: TimelineEntry, label: string) {
  if (!n) {
    return false;
  }

  if (n.__typename === "LabeledEvent") {
    return n.label && sameIgnoreCase(n.label.name, label);
  }

  return kadoOwn(ctx, n.assignee?.login);
}

function humanRequester(ctx: Intake, card: ReadyCard, label: string) {
  const actors = (card.timelineItems?.nodes ?? [])
    .filter((n) => requested(ctx, n, label))
    .toReversed()
    .map((n) => n?.actor);

  return actors.find(
    (a) => a && !kadoOwn(ctx, a.login) && a.__typename !== "Bot",
  )?.login;
}

function humanAuthor(ctx: Intake, card: ReadyCard) {
  const login = card.author?.login;

  return login && !kadoOwn(ctx, login) && !login.endsWith("[bot]")
    ? login
    : undefined;
}

/**
 * Who a swept card's run is for, held to the check the assignment and
 * label webhooks apply: a member. That's whoever last assigned or
 * labelled it, else its author. A card Kado filed itself, with nobody
 * else to name, is Kado's own request. Undefined when no member asked.
 */
export async function sweepRequester(
  ctx: Intake,
  args: {
    installationId: number;
    repository: Repository;
    card: ReadyCard;
    label: string;
  },
) {
  const { card, label } = args;
  const candidate = memberCandidate(ctx, card, label);

  if (candidate) {
    return (await ctx.handlers.isMember(args, candidate))
      ? candidate
      : undefined;
  }

  // Only Kado (or a bot) is on record: trusted only if Kado filed it.
  return kadoOwn(ctx, card.author?.login) ? ctx.app.accountLogin : undefined;
}

function memberCandidate(ctx: Intake, card: ReadyCard, label: string) {
  return humanRequester(ctx, card, label) ?? humanAuthor(ctx, card);
}
