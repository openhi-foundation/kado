import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import { auditTaskWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { FollowUpRecord } from "../../../substrate/types/github";
import type { TaskRecord, WaitingRecord } from "../../../substrate/types/task";
import { tryConditional } from "../../../substrate/utils/conditional";
import { changeFollowUp } from "../pulls/followups";
import { getAssignment, getTask } from "../tasks/queries";

export interface WaitsResumeDeps extends CoordinatorContext {
  readonly changeFollowUp?: (
    repository: string,
    number: number,
    change: Parameters<typeof changeFollowUp>[1]["change"],
  ) => Promise<FollowUpRecord | undefined>;
}

export const applyFollowUpWaitChange = (
  deps: WaitsResumeDeps,
  args: {
    readonly repository: string;
    readonly pullNumber: number;
    readonly waitingId: string;
    readonly resumedId: string;
  },
) => {
  const change = (f: FollowUpRecord | undefined) =>
    f?.assignmentId === args.waitingId
      ? { ...f, assignmentId: args.resumedId, waiting: false }
      : undefined;

  return deps.changeFollowUp
    ? deps.changeFollowUp(args.repository, args.pullNumber, change)
    : changeFollowUp(deps, {
        repository: args.repository,
        number: args.pullNumber,
        change,
      });
};

interface ResumeArgs {
  readonly taskId: string;
  readonly waiting: WaitingRecord;
  readonly from: AssignmentRecord;
  readonly resumedId: string;
}

const syncFollowUpWaitPr = async (
  deps: WaitsResumeDeps,
  args: ResumeArgs,
): Promise<void> => {
  const c = args.from.source.context ?? {};

  if (!(c.followUp || c.fixRun) || !c.pullNumber) {
    return;
  }

  const repository = `${String(c.owner)}/${String(c.repo)}`;
  const pullNumber = Number(c.pullNumber);
  const waitingId = args.waiting.assignmentId;

  await applyFollowUpWaitChange(deps, {
    repository,
    pullNumber,
    waitingId,
    resumedId: args.resumedId,
  });

  await tryConditional(() =>
    deps.client.send(
      new UpdateCommand({
        TableName: deps.tableName,
        Key: key.pullRequest(repository, pullNumber),
        UpdateExpression: "SET fix.assignmentId = :r",
        ConditionExpression: "fix.assignmentId = :w",
        ExpressionAttributeValues: { ":r": args.resumedId, ":w": waitingId },
      }),
    ),
  );
};

export const settleResume = async (
  deps: WaitsResumeDeps,
  args: ResumeArgs,
): Promise<void> => {
  await syncFollowUpWaitPr(deps, args);
  await tryConditional(() =>
    deps.client.send(
      new UpdateCommand({
        TableName: deps.tableName,
        Key: key.task(args.taskId),
        UpdateExpression: "REMOVE waiting",
        ConditionExpression: "waiting.assignmentId = :a",
        ExpressionAttributeValues: { ":a": args.waiting.assignmentId },
      }),
    ),
  );
};

interface ResumeSearch {
  readonly waitingId: string;
  done: boolean;
  resumedId: string | undefined;
}

const checkResumedAssignment = async (
  ctx: CoordinatorContext,
  id: string | undefined,
  search: ResumeSearch,
): Promise<void> => {
  if (!id || id === search.waitingId) {
    search.done = true;

    return;
  }

  const run = await getAssignment(ctx, id);

  if (run?.source.deliveryId === `answer:${search.waitingId}`) {
    search.done = true;
    search.resumedId = id;
  }
};

const findResumedId = async (
  ctx: CoordinatorContext,
  task: TaskRecord,
  waitingId: string,
): Promise<string | undefined> => {
  const search: ResumeSearch = { waitingId, done: false, resumedId: undefined };

  for (let i = task.assignmentIds.length - 1; i >= 0 && !search.done; i--) {
    await checkResumedAssignment(ctx, task.assignmentIds[i], search);
  }

  return search.resumedId;
};

export const settlePartialResume = async (
  deps: WaitsResumeDeps,
  taskId: string,
): Promise<boolean> => {
  await auditTaskWrite(deps, "settlePartialResume", taskId);

  const task = await getTask(deps, taskId);

  if (!task?.waiting) {
    return false;
  }

  const resumedId = await findResumedId(deps, task, task.waiting.assignmentId);

  if (!resumedId) {
    return false;
  }

  const asked = await getAssignment(deps, task.waiting.assignmentId);

  if (!asked) {
    return false;
  }

  await settleResume(deps, {
    taskId,
    waiting: task.waiting,
    from: asked,
    resumedId,
  });

  return true;
};
