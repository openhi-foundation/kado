import type { UpdateCommandInput } from "@aws-sdk/lib-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../table";
import { auditTaskWrite } from "../substrate/middleware/audit";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { StoredTableItem } from "../substrate/middleware/store";

const buildGuardStopUpdate = (
  taskId: string,
  stop: { readonly rule: string; readonly assignmentId: string } | undefined,
): Omit<UpdateCommandInput, "TableName"> => {
  const base: Omit<UpdateCommandInput, "TableName"> = {
    Key: key.task(taskId),
    UpdateExpression: stop
      ? "SET guardStopRule = :r, guardStopAssignmentId = :a"
      : "REMOVE guardStopRule, guardStopAssignmentId",
    ConditionExpression: "attribute_exists(pk)",
    ReturnValues: "UPDATED_OLD",
  };

  if (!stop) {
    return base;
  }

  return {
    ...base,
    ExpressionAttributeValues: {
      ":r": stop.rule,
      ":a": stop.assignmentId,
    },
  };
};

const parseGuardStopAttributes = (Attributes?: StoredTableItem) => {
  if (!Attributes?.guardStopRule) {
    return undefined;
  }

  return {
    rule: String(Attributes.guardStopRule),
    assignmentId: Attributes.guardStopAssignmentId
      ? String(Attributes.guardStopAssignmentId)
      : undefined,
  };
};

export const noteGuardStop = async (
  ctx: CoordinatorContext,
  taskId: string,
  stop: { rule: string; assignmentId: string } | undefined,
): Promise<{ rule: string; assignmentId?: string } | undefined> => {
  await auditTaskWrite(ctx, "noteGuardStop", taskId);

  const command = buildGuardStopUpdate(taskId, stop);

  const { Attributes } = await ctx.client.send(
    new UpdateCommand({ ...command, TableName: ctx.tableName }),
  );

  return parseGuardStopAttributes(Attributes);
};
