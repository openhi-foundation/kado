import { key } from "../../../table";
import { auditTaskWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { setTaskWaitingRaw } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { TaskRecord } from "../../../substrate/types/task";
import { activeAssignment } from "../tasks/conversations";
import { getTask } from "../tasks/queries";
import { cancelAssignmentTx } from "./cancel";

export interface SupersedeDeps extends CoordinatorContext {
  readonly activeAssignment?: (
    task: TaskRecord,
  ) => Promise<AssignmentRecord | undefined>;
}

const buildClearTaskWaitingUpdate = (
  ctx: CoordinatorContext,
  taskId: string,
) => ({
  TableName: ctx.tableName,
  Key: key.task(taskId),
  UpdateExpression: "REMOVE waiting",
  ConditionExpression: "attribute_exists(pk)",
});

const canSupersedeTask = (
  task: TaskRecord | undefined,
  active: AssignmentRecord | undefined,
): task is TaskRecord => {
  if (!task) {
    return false;
  }

  if (active) {
    return active.state === "waiting_for_input";
  }

  return Boolean(task.waiting);
};

const resolveActiveTaskAssignment = (
  deps: SupersedeDeps,
  task: TaskRecord | undefined,
) => {
  if (!task) {
    return Promise.resolve(undefined);
  }

  return deps.activeAssignment
    ? deps.activeAssignment(task)
    : activeAssignment(deps, task);
};

export const supersede = async (
  deps: SupersedeDeps,
  taskId: string,
): Promise<boolean> => {
  await auditTaskWrite(deps, "supersede", taskId);

  const task = await getTask(deps, taskId);
  const active = await resolveActiveTaskAssignment(deps, task);

  if (!canSupersedeTask(task, active)) {
    return false;
  }

  if (active) {
    await cancelAssignmentTx(deps, {
      assignment: active,
      taskId,
      reason: "superseded",
      now: deps.now().toISOString(),
      extraItems: [{ Update: buildClearTaskWaitingUpdate(deps, taskId) }],
    });
  } else if (task.waiting) {
    await setTaskWaitingRaw(deps, taskId, null);
  }

  return true;
};
