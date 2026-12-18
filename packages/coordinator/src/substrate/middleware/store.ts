import type { AssignmentState } from "@kado/protocol";
import type { QueryCommandOutput } from "@aws-sdk/lib-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { NativeAttributeValue } from "@aws-sdk/util-dynamodb";
import { CoordinatorError } from "../../errors";
import { newId } from "../../ids";
import type { QueryAllInput } from "../../table";
import { INDEX, itemsOfType, key, queryAllPages } from "../../table";
import type { AssignmentRecord } from "../types/assignment";
import type { SourceRef } from "../types/common";
import { readAssignment, readTask } from "../types/readers";
import type { TaskRecord, WaitingRecord } from "../types/task";
import { getItem, strip } from "../utils/dynamo";
import { auditLeaseWrite } from "./audit";
import type { CoordinatorAuditDeps, CoordinatorStoreDeps } from "./context";

export type { QueryAllInput };

export type StoredTableItem = NonNullable<QueryCommandOutput["Items"]>[number];

export interface OutboxPutArgs {
  readonly taskId: string;
  readonly assignmentId: string;
  readonly state: AssignmentState;
  readonly reason?: string;
  readonly detail?: Record<string, string>;
  readonly source: SourceRef;
  readonly now: string;
}

/** Every item a query finds, page after page. */
export const queryAll = (
  deps: CoordinatorStoreDeps,
  input: QueryAllInput,
): Promise<Array<StoredTableItem>> =>
  queryAllPages(deps.client, deps.tableName, input);

export const scanType = async (
  deps: CoordinatorStoreDeps,
  type: string,
): Promise<Array<StoredTableItem>> =>
  (await itemsOfType(deps.client, deps.tableName, type)).map(strip);

export const readAssignmentRaw = (
  deps: CoordinatorStoreDeps,
  assignmentId: string,
): Promise<AssignmentRecord | undefined> =>
  getItem(deps, key.assignment(assignmentId), true).then((item) =>
    item ? readAssignment(item) : undefined,
  );

export const readTaskRaw = (
  deps: CoordinatorStoreDeps,
  taskId: string,
): Promise<TaskRecord | undefined> =>
  getItem(deps, key.task(taskId), true).then((item) =>
    item ? readTask(item) : undefined,
  );

export const noAssignmentError = (assignmentId: string): CoordinatorError =>
  new CoordinatorError("not_found", `no assignment ${assignmentId}`);

export const requireAssignment = async (
  deps: CoordinatorStoreDeps,
  assignmentId: string,
  read?: (id: string) => Promise<AssignmentRecord | undefined>,
): Promise<AssignmentRecord> => {
  const assignment = await (read ?? ((id) => readAssignmentRaw(deps, id)))(
    assignmentId,
  );

  if (!assignment) {
    throw noAssignmentError(assignmentId);
  }

  return assignment;
};

export interface TaskAttrToggle {
  readonly taskId: string;
  readonly attr: string;
  readonly value: NativeAttributeValue;
}

export const toggleTaskAttr = async (
  deps: CoordinatorStoreDeps,
  toggle: TaskAttrToggle,
): Promise<void> => {
  const values =
    toggle.value !== undefined && toggle.value !== null
      ? Object.fromEntries([[":v", toggle.value]])
      : undefined;

  await deps.client.send(
    new UpdateCommand({
      TableName: deps.tableName,
      Key: key.task(toggle.taskId),
      UpdateExpression: values ? "SET #attr = :v" : "REMOVE #attr",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: { "#attr": toggle.attr },
      ...(values ? { ExpressionAttributeValues: values } : undefined),
    }),
  );
};

export const setTaskWaitingRaw = (
  deps: CoordinatorStoreDeps,
  taskId: string,
  waiting: WaitingRecord | null,
): Promise<void> =>
  toggleTaskAttr(deps, { taskId, attr: "waiting", value: waiting });

export const requireAssignmentForStart = (
  deps: CoordinatorStoreDeps & CoordinatorAuditDeps,
  assignmentId: string,
): Promise<AssignmentRecord> =>
  auditLeaseWrite(deps, "start", assignmentId).then(() =>
    requireAssignment(deps, assignmentId),
  );

export const outboxPut = (deps: CoordinatorStoreDeps, args: OutboxPutArgs) => {
  const outboxId = newId("obx");

  return {
    Put: {
      TableName: deps.tableName,
      Item: {
        ...key.outbox(outboxId),
        type: "outbox",
        outboxId,
        taskId: args.taskId,
        assignmentId: args.assignmentId,
        state: args.state,
        reason: args.reason,
        detail: args.detail,
        source: args.source,
        createdAt: args.now,
        gsi1pk: INDEX.outbox,
        gsi1sk: `${args.now}#${outboxId}`,
      },
    },
  };
};
