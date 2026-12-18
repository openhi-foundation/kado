import type { TaskSize } from "@kado/protocol";
import { TASK_SIZES } from "@kado/protocol";
import { orgOf } from "../budget";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { AssignmentRecord } from "../substrate/types/assignment";
import type { OwnerRecord, PoolRecord } from "../substrate/types/org";
import { poolForSize, taskSize } from "../substrate/utils/source";
import { getOwner } from "./owners";
import { getPool } from "./pools";

const isSmallerPool = (a: PoolRecord, b: PoolRecord): boolean =>
  b.cpu < a.cpu || b.memory < a.memory;

const isPoolDowngrade = async (
  ctx: CoordinatorContext,
  currentPoolId: string,
  targetPoolId: string,
): Promise<boolean> => {
  const [current, target] = await Promise.all([
    getPool(ctx, currentPoolId),
    getPool(ctx, targetPoolId),
  ]);

  return Boolean(current && target && isSmallerPool(current, target));
};

const canPromotePool = async (
  ctx: CoordinatorContext,
  args: {
    readonly owner: OwnerRecord;
    readonly next: TaskSize;
    readonly currentPoolId: string | undefined;
    readonly targetPoolId: string;
  },
): Promise<boolean> => {
  if (args.targetPoolId === args.currentPoolId) {
    return false;
  }

  if (args.owner.sizes?.[args.next] || !args.currentPoolId) {
    return true;
  }

  return !(await isPoolDowngrade(ctx, args.currentPoolId, args.targetPoolId));
};

const resolveNextTarget = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
) => {
  const size = assignment.size ?? taskSize(assignment.kind, assignment.tier);
  const next = TASK_SIZES[TASK_SIZES.indexOf(size) + 1];

  if (!next) {
    return undefined;
  }

  const owner = await getOwner(ctx, orgOf(assignment.repository));

  return owner ? { next, owner, target: poolForSize(owner, next) } : undefined;
};

export const biggerPool = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
): Promise<
  { readonly poolId: string; readonly size: TaskSize } | undefined
> => {
  const resolved = await resolveNextTarget(ctx, assignment);

  if (!resolved) {
    return undefined;
  }

  const ok = await canPromotePool(ctx, {
    owner: resolved.owner,
    next: resolved.next,
    currentPoolId: assignment.poolId,
    targetPoolId: resolved.target.poolId,
  });

  return ok ? resolved.target : undefined;
};
