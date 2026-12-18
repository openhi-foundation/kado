import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import { readTasks } from "../../../substrate/types/readers";
import type { TaskRecord } from "../../../substrate/types/task";

export const listTasks = async (
  ctx: CoordinatorContext,
): Promise<Array<TaskRecord>> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "listTasks",
    owner: "*",
  });

  return readTasks(await scanType(ctx, "task"));
};

export const listBlockedTasks = async (
  ctx: CoordinatorContext,
): Promise<Array<TaskRecord>> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "listBlockedTasks",
    owner: "*",
  });

  return readTasks(await scanType(ctx, "task")).filter((t) =>
    Boolean(t.blockedAt),
  );
};

export const listStalledTasks = async (
  ctx: CoordinatorContext,
): Promise<Array<TaskRecord>> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "listStalledTasks",
    owner: "*",
  });

  return readTasks(await scanType(ctx, "task")).filter(
    (t) => Boolean(t.waiting) || Boolean(t.urgent),
  );
};
