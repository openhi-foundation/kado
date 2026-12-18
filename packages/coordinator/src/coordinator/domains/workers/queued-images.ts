import { imageForRole, roleOfWork } from "../../../roles";
import { queueFor } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll } from "../../../substrate/middleware/store";
import { tryReadAssignment } from "../../../substrate/types/readers";
import { getPool } from "../../../pools/pools";

export const queuedImages = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<Map<string, number>> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "queuedImages",
    owner: "*",
    subject: poolId,
  });

  const pool = await getPool(ctx, poolId);
  const counts = new Map<string, number>();

  if (!pool) {
    return counts;
  }

  const items = await queryAll(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: "gsi1pk = :q",
    ExpressionAttributeValues: { ":q": queueFor(poolId) },
  });

  items.forEach((item) => {
    const work = tryReadAssignment(item);

    const image = work
      ? imageForRole(pool, roleOfWork(work), work.roleImage)
      : undefined;

    if (image) {
      counts.set(image, (counts.get(image) ?? 0) + 1);
    }
  });

  return counts;
};
