import type { StartedTasks, Rooms } from "./capacity";
import { cardResolver } from "./installations";
import type {
  Coordinator,
  BoardRecord,
  BoardItemRecord,
  CreateTaskInput,
} from "../../../coordinator";
import { boardOwner } from "../../../substrate/utils/strings";
import { roomFull } from "./capacity";
import type { Intake } from "../context";
import { startLabel } from "../labels";
import type { ResolvedCards } from "./installations";
import { sweepCard } from "./ready-card";

interface SweepPass extends StartedTasks {
  movedAt: Map<string, string>;
}

export interface ReadyGroup extends SweepPass {
  rooms: Rooms;
  key: string;
  label: string;
  resolve: ReturnType<typeof cardResolver>;
}

async function readyColumns(store: Coordinator) {
  const ready = new Map<string, Set<string>>();

  for (const board of await store.listBoards()) {
    addColumns(ready, board);
  }

  return ready;
}

function addColumns(ready: Map<string, Set<string>>, board: BoardRecord) {
  const columns = board.settings.ready;

  if (columns?.length) {
    ready.set(board.board, new Set(columns.map((c) => c.toLowerCase())));
  }
}

function groupCard(
  card: BoardItemRecord,
  seen: Set<string>,
  groups: Map<string, string[]>,
) {
  if (seen.has(card.contentId)) {
    return;
  }

  seen.add(card.contentId);
  const owner = boardOwner(card.board);
  const ids = groups.get(owner) ?? [];
  ids.push(card.contentId);
  groups.set(owner, ids);
}

function rememberMove(card: BoardItemRecord, movedAt: Map<string, string>) {
  const at = card.columnChangedAt;

  if (at && at > (movedAt.get(card.contentId) ?? "")) {
    movedAt.set(card.contentId, at);
  }
}

function groupCards(cards: BoardItemRecord[], movedAt: Map<string, string>) {
  const seen = new Set<string>();
  const groups = new Map<string, string[]>();

  for (const card of cards) {
    rememberMove(card, movedAt);
    groupCard(card, seen, groups);
  }

  return groups;
}

async function readyGroup(
  ctx: Intake,
  owner: string,
  pass: SweepPass,
): Promise<ReadyGroup | undefined> {
  let installationId;

  try {
    installationId = await ctx.app.installationFor(owner);
  } catch {
    return undefined;
  }

  const label = await startLabel(ctx, owner).catch(() => undefined);

  if (!label || (await ctx.store.budgetReached(owner).catch(() => undefined))) {
    return undefined;
  }

  const key = owner.toLowerCase();
  const rooms: Rooms = new Map([[key, await ctx.store.pools.drinking(owner)]]);

  return {
    ...pass,
    rooms,
    key,
    label,
    resolve: cardResolver(ctx, { org: owner, installationId }, false),
  };
}

async function sweepBatch(ctx: Intake, group: ReadyGroup, batch: string[]) {
  const resolved: ResolvedCards = new Map();
  await group.resolve(batch, resolved);

  for (let i = 0; i < batch.length && !roomFull(group, group.key); i++) {
    await sweepCard(ctx, resolved.get(batch[i]), group);
  }
}

async function sweepOwner(
  ctx: Intake,
  [owner, ids]: [string, string[]],
  pass: SweepPass,
) {
  const group = await readyGroup(ctx, owner, pass);

  if (!group) {
    return;
  }

  for (let i = 0; i < ids.length && !roomFull(group, group.key); i += 50) {
    await sweepBatch(ctx, group, ids.slice(i, i + 50));
  }
}

export async function sweepReadyColumns(
  ctx: Intake,
): Promise<CreateTaskInput[]> {
  if (!ctx.boards || !ctx.coordinator) {
    return [];
  }

  const ready = await readyColumns(ctx.coordinator);

  if (!ready.size) {
    return [];
  }

  const cards = (await ctx.coordinator.listBoardItems())
    .filter((i) => ready.get(i.board)?.has((i.column ?? "").toLowerCase()))
    .toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt));

  const pass: SweepPass = { tasks: [], started: new Map(), movedAt: new Map() };

  for (const group of groupCards(cards, pass.movedAt)) {
    await sweepOwner(ctx, group, pass);
  }

  return pass.tasks;
}
