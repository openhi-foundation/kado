import { loadSiblingInstallations } from "./siblings";
import type { ReadyCard } from "./ready-query";
import type { Intake } from "../context";
import { isPermissionError } from "../../app";
import { sameIgnoreCase, errorMessage } from "../../../substrate/utils/strings";
import { READY_CARDS } from "./ready-query";
import type { BoardItemRecord } from "../../../coordinator";

export interface Installation {
  readonly org: string;
  readonly installationId: number;
}

export type ResolvedCard = {
  card: ReadyCard & Required<Pick<ReadyCard, "id" | "repository">>;
  installationId: number;
};

export type ResolvedCards = Map<string, ResolvedCard>;

function recordCard(
  ctx: Intake,
  { candidate, resolvedById }: Batch,
  card: ReadyCard | null,
) {
  if (!hasRepository(card)) {
    return;
  }

  const { owner, name } = card.repository;

  if (
    !sameIgnoreCase(owner.login, candidate.org) ||
    !ctx.app.servesRepository(owner.login, name)
  ) {
    return;
  }

  resolvedById.set(card.id, {
    card,
    installationId: candidate.installationId,
  });
}

interface Batch {
  candidate: Installation;
  resolvedById: ResolvedCards;
  strict: boolean;
}

async function fetchReadyCardsBatch(
  ctx: Intake,
  batch: Batch,
  ids: ReadonlyArray<string>,
) {
  const { candidate, strict, resolvedById } = batch;
  let found;

  try {
    found = await queryCards(ctx, candidate, ids);
  } catch (error) {
    if (strict && isPermissionError(error)) {
      throw error;
    }

    ctx.log({
      msg: fetchFailure(strict),
      owner: candidate.org,
      error: errorMessage(error),
    });

    return [...ids];
  }

  for (const card of found) {
    recordCard(ctx, batch, card);
  }

  return ids.filter((id) => !resolvedById.has(id));
}

async function resolveSiblings(
  ctx: Intake,
  batch: Batch,
  { siblings, ids }: { siblings: Installation[]; ids: string[] },
) {
  const pending = { ids };

  for (let i = 0; i < siblings.length && pending.ids.length; i++) {
    await resolveMissing(ctx, { ...batch, candidate: siblings[i] }, pending);
  }
}

/** Resolve missing cards only with sibling installations in the same Kado org.
 * The sweep can stop at capacity between batches; replenishment needs all ids. */
export function cardResolver(
  ctx: Intake,
  candidate: Installation,
  strict: boolean,
) {
  let siblings: Installation[] | undefined;

  return async (ids: ReadonlyArray<string>, resolvedById: ResolvedCards) => {
    const batch = { candidate, strict, resolvedById };
    const pending = await fetchReadyCardsBatch(ctx, batch, ids);

    if (pending.length) {
      siblings ??= await loadSiblingInstallations(ctx, candidate.org, strict);
      await resolveSiblings(ctx, batch, { siblings, ids: pending });
    }
  };
}

export async function resolveCardsByIds(
  ctx: Intake,
  candidate: Installation,
  items: BoardItemRecord[],
) {
  const resolve = cardResolver(ctx, candidate, true);
  const resolved: ResolvedCards = new Map();
  const ids = items.map((i) => i.contentId);

  for (let i = 0; i < ids.length; i += 50) {
    await resolve(ids.slice(i, i + 50), resolved);
  }

  return resolved;
}

function hasRepository(card: ReadyCard | null): card is ResolvedCard["card"] {
  return Boolean(card?.id && card.repository);
}

async function queryCards(
  ctx: Intake,
  candidate: Installation,
  ids: ReadonlyArray<string>,
) {
  return (
    (
      await ctx.app.graphql<{ nodes?: Array<ReadyCard | null> | null }>(
        candidate.installationId,
        READY_CARDS,
        { ids },
        { allowNotFound: true },
      )
    ).nodes ?? []
  );
}

async function resolveMissing(
  ctx: Intake,
  batch: Batch,
  pending: { ids: string[] },
) {
  pending.ids = await fetchReadyCardsBatch(ctx, batch, pending.ids);
}

function fetchFailure(strict: boolean) {
  return strict ? "kado.replenish_fetch_failed" : "kado.ready_sweep_failed";
}
