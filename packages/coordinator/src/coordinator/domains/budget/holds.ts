import type { AssignmentKind, OrgSpend } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { BUDGET_HOLD, holdLine, orgOf } from "../../../budget";
import { cancelledIndexes, isConditionalFailure } from "../../../errors";
import { INDEX, key, queueFor } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { outboxPut } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { SourceRef } from "../../../substrate/types/common";
import { issueWork } from "../../../substrate/utils/source";

export const holdsIssue = (
  source: SourceRef,
  kind: AssignmentKind | undefined,
  org: string,
): boolean =>
  source.kind === "github" &&
  kind !== "qa" &&
  kind !== "review" &&
  issueWork(org, source.context);

const buildHoldUpdate = (
  ctx: CoordinatorContext,
  input: {
    readonly candidate: AssignmentRecord;
    readonly spend: OrgSpend;
    readonly now: string;
  },
) => ({
  Update: {
    TableName: ctx.tableName,
    Key: key.assignment(input.candidate.assignmentId),
    UpdateExpression: "SET gsi1pk = :held, gsi1sk = :hsk, heldAt = :now",
    ConditionExpression:
      "#state = :queued AND generation = :gen AND gsi1pk = :q",
    ExpressionAttributeNames: { "#state": "state" },
    ExpressionAttributeValues: {
      ":held": INDEX.held,
      ":hsk": `${input.spend.org}#${input.candidate.createdAt}#${input.candidate.assignmentId}`,
      ":now": input.now,
      ":queued": "queued",
      ":gen": input.candidate.generation,
      ":q": queueFor(input.candidate.poolId),
    },
  },
});

const buildHoldTxItems = (
  ctx: CoordinatorContext,
  candidate: AssignmentRecord,
  spend: OrgSpend,
) => {
  const now = ctx.now().toISOString();
  const heldUpdate = buildHoldUpdate(ctx, { candidate, spend, now });
  const org = orgOf(candidate.repository);

  if (!holdsIssue(candidate.source, candidate.kind, org)) {
    return [heldUpdate];
  }

  return [
    heldUpdate,
    outboxPut(ctx, {
      taskId: candidate.taskId,
      assignmentId: candidate.assignmentId,
      state: "queued",
      reason: BUDGET_HOLD,
      detail: { hold: holdLine(spend) },
      source: candidate.source,
      now,
    }),
  ];
};

export const holdForBudget = async (
  ctx: CoordinatorContext,
  candidate: AssignmentRecord,
  spend: OrgSpend,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: buildHoldTxItems(ctx, candidate, spend),
      }),
    );

    return true;
  } catch (error) {
    if (isConditionalFailure(error) || cancelledIndexes(error).includes(0)) {
      return false;
    }

    throw error;
  }
};
