import type { Intake } from "../context";
import type {
  ReplenishmentMove,
  ReplenishCandidateInput,
} from "../../../checkins/pm";
import { isPermissionError } from "../../app";
import { errorMessage } from "../../../substrate/utils/strings";
import type { ReadyCard } from "./ready-query";
import type { CardMeta } from "./effects";
import type { BoardItemRecord } from "../../../coordinator";
import type { ResolvedCard, Installation } from "./installations";
import { isReplenishClaimed } from "./claimed";
import { cardOpenWaits } from "./blockers";
import { resolveCardsByIds } from "./installations";
import { isReadyCardEligible } from "../../../checkins/pm";

export function cardFailure(
  ctx: Intake,
  card: Pick<ReplenishmentMove, "board" | "contentId" | "ref">,
  message: string,
) {
  ctx.log({
    msg: "kado.replenish_card_failed",
    ...card,
    error: message,
  });
}

function eligibility(card: ReadyCard) {
  return {
    state: card.state,
    labels: card.labels.nodes.map((l) => l.name),
    assignees: card.assignees.nodes.map((a) => a.login),
  };
}

interface CandidateSet {
  candidates: ReplenishCandidateInput[];
  metaById: Map<string, CardMeta>;
}

interface OpenItem {
  item: BoardItemRecord;
  entry: ResolvedCard;
  ref: string;
}

async function collectCandidate(
  ctx: Intake,
  { item, entry, ref }: OpenItem,
  { candidates, metaById }: CandidateSet,
) {
  const { card, installationId } = entry;

  if (await isReplenishClaimed(ctx, card.id)) {
    return;
  }

  const openWaitsOn = await cardOpenWaits(ctx, entry);
  candidates.push({
    contentId: card.id,
    itemId: item.itemId,
    ref,
    number: card.number,
    title: card.title,
    body: card.body,
    column: item.column ?? undefined,
    ...eligibility(card),
    ...(openWaitsOn.length && { openWaitsOn }),
  });
  metaById.set(card.id, {
    installationId,
    owner: card.repository.owner.login,
    repo: card.repository.name,
  });
}

async function inspectItem(
  ctx: Intake,
  { item, entry }: { item: BoardItemRecord; entry?: ResolvedCard },
  visit: (item: OpenItem) => Promise<void>,
) {
  if (!entry) {
    return;
  }

  const { card } = entry;

  if (card.state !== "OPEN") {
    return;
  }

  const ref = `${card.repository.nameWithOwner}#${card.number}`;

  try {
    await visit({ item, entry, ref });
  } catch (error) {
    if (isPermissionError(error)) {
      throw error;
    }

    cardFailure(
      ctx,
      { board: item.board, contentId: item.contentId, ref },
      errorMessage(error),
    );
  }
}

async function visitOpen(
  ctx: Intake,
  {
    installation,
    items,
  }: { installation: Installation; items: BoardItemRecord[] },
  visit: (item: OpenItem) => Promise<void>,
) {
  const resolved = await resolveCardsByIds(ctx, installation, items);

  for (const item of items) {
    await inspectItem(
      ctx,
      { item, entry: resolved.get(item.contentId) },
      visit,
    );
  }
}

export async function collectBacklogCandidates(
  ctx: Intake,
  installation: Installation,
  items: BoardItemRecord[],
) {
  const result: CandidateSet = { candidates: [], metaById: new Map() };
  await visitOpen(ctx, { installation, items }, (item) =>
    collectCandidate(ctx, item, result),
  );

  return result;
}

export async function countEligibleReadyCards(
  ctx: Intake,
  installation: Installation,
  {
    items,
    blockedLabels,
  }: { items: BoardItemRecord[]; blockedLabels: string[] },
) {
  let count = 0;
  const kadoLogins = [ctx.app.accountLogin, ctx.app.botLogin];
  await visitOpen(ctx, { installation, items }, async ({ entry }) => {
    const openWaitsOn = await cardOpenWaits(ctx, entry);

    if (
      isReadyCardEligible(
        { ...eligibility(entry.card), openWaitsOn },
        { blockedLabels, kadoLogins },
      )
    ) {
      count++;
    }
  });

  return count;
}
