import type { TaskSize } from "@kado/protocol";
import { isTerminal } from "@kado/protocol";
import { orgOf } from "../budget";
import { auditTask } from "../substrate/middleware/audit";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { StoredTableItem } from "../substrate/middleware/store";
import { scanType } from "../substrate/middleware/store";
import type { AssignmentRecord } from "../substrate/types/assignment";
import type { Drinking } from "../substrate/types/common";
import { DRINKING_PER_WORKER } from "../substrate/types/common";
import type { OwnerRecord } from "../substrate/types/org";
import { tryReadAssignment, tryReadTask } from "../substrate/types/readers";
import { issueWork, poolForSize } from "../substrate/utils/source";
import { sameIgnoreCase } from "../substrate/utils/strings";
import { listBoards } from "../substrate/list-boards";
import { getOwner, ownerPoolIds } from "./owners";
import { getPool } from "./pools";

export const movesBlockedCards = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<boolean> =>
  (await listBoards(ctx)).some(
    (b) =>
      sameIgnoreCase(orgOf(b.board), owner) &&
      Boolean(b.settings.columns.blocked),
  );

const activePoolSlots = async (
  ctx: CoordinatorContext,
  record: OwnerRecord,
): Promise<number> => {
  const pools = await Promise.all(
    ownerPoolIds(record).map((id) => getPool(ctx, id)),
  );

  return pools.reduce(
    (sum, pool) => (pool?.status === "active" ? sum + pool.slots : sum),
    0,
  );
};

const isBlockedWaiting = (
  state: AssignmentRecord["state"],
  blockedMoves: boolean,
): boolean => blockedMoves && state === "waiting_for_input";

const isLiveState = (a: AssignmentRecord, blockedMoves: boolean): boolean =>
  !isBlockedWaiting(a.state, blockedMoves) && !isTerminal(a.state);

const isLiveIssueAssignment = (
  item: StoredTableItem,
  owner: string,
  blockedMoves: boolean,
): string | undefined => {
  const a = tryReadAssignment(item);

  if (!a || !isLiveState(a, blockedMoves)) {
    return undefined;
  }

  return issueWork(owner, a.source?.context) ? a.taskId : undefined;
};

const collectLiveIssueTaskIds = (
  items: ReadonlyArray<StoredTableItem>,
  owner: string,
  blockedMoves: boolean,
): Array<string> =>
  items.flatMap(
    (item) => isLiveIssueAssignment(item, owner, blockedMoves) ?? [],
  );

const hasOpenWaiting = (
  task: ReturnType<typeof tryReadTask>,
): task is NonNullable<ReturnType<typeof tryReadTask>> => {
  if (!task || !task.waiting) {
    return false;
  }

  const waiters = task.waiting.on;

  return !waiters || waiters.length === 0;
};

const isWaitingIssueTask = (
  item: StoredTableItem,
  owner: string,
): string | undefined => {
  const t = tryReadTask(item);

  if (!hasOpenWaiting(t)) {
    return undefined;
  }

  return issueWork(owner, t.source.context) ? t.taskId : undefined;
};

const collectWaitingIssueTaskIds = (
  items: ReadonlyArray<StoredTableItem>,
  owner: string,
  blockedMoves: boolean,
): Array<string> => {
  if (blockedMoves) {
    return [];
  }

  return items.flatMap((item) => isWaitingIssueTask(item, owner) ?? []);
};

export const drinking = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<Drinking | undefined> => {
  await auditTask(ctx, { operation: "drinking", action: "read", owner });

  const record = await getOwner(ctx, owner);

  if (!record) {
    return undefined;
  }

  const slots = await activePoolSlots(ctx, record);

  if (!slots) {
    return undefined;
  }

  const blockedMoves = await movesBlockedCards(ctx, owner);

  const [assignments, tasks] = await Promise.all([
    scanType(ctx, "assignment"),
    scanType(ctx, "task"),
  ]);

  const live = new Set([
    ...collectLiveIssueTaskIds(assignments, owner, blockedMoves),
    ...collectWaitingIssueTaskIds(tasks, owner, blockedMoves),
  ]);

  return { used: live.size, limit: DRINKING_PER_WORKER * slots };
};

export const poolForRepository = async (
  ctx: CoordinatorContext,
  repository: string,
  size: TaskSize = "medium",
): Promise<{ poolId?: string; size: TaskSize }> => {
  const owner = await getOwner(ctx, orgOf(repository));

  return owner ? poolForSize(owner, size) : { size };
};
