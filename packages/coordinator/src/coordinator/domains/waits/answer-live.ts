import { planDecision, planFeedbackPrompt, planPending } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { logApproval } from "../../../substrate/middleware/ocel";
import {
  isLiveAnswerable,
  isUnansweredReconcileWait,
  type AssignmentRecord,
} from "../../../substrate/types/assignment";

export { isLiveAnswerable, isUnansweredReconcileWait };
import type { WaitingRecord } from "../../../substrate/types/task";
import { tryConditional } from "../../../substrate/utils/conditional";

export const recordApproval = (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  by: string | undefined,
): Promise<void> => logApproval(ctx, assignment, by);

export const buildResumeInput = (waiting: WaitingRecord, told: string) => ({
  question: waiting.question,
  answer: told,
  ...(waiting.fromSha ? { diffBase: waiting.diffBase } : undefined),
  agent: waiting.agent,
  sessionId: waiting.sessionId,
  hasSession: waiting.hasSession,
  sessionFrom: waiting.hasSession ? waiting.assignmentId : undefined,
});

export const resolvePlanReply = (
  assignment: AssignmentRecord,
  text: string,
) => {
  if (!planPending(assignment)) {
    return { approving: false, told: text };
  }

  const decision = planDecision(assignment, text);

  return {
    approving: decision.approved,
    told: decision.approved ? decision.told : planFeedbackPrompt(text),
  };
};

const conditionForState = (
  state: "waiting_for_input" | "reconciliation_required",
) =>
  state === "reconciliation_required"
    ? "#state = :expected AND attribute_exists(question) AND attribute_not_exists(answer)"
    : "#state = :expected AND attribute_not_exists(answer)";

const buildLiveAnswerCommand = (
  ctx: CoordinatorContext,
  args: {
    readonly assignmentId: string;
    readonly expectedState: "waiting_for_input" | "reconciliation_required";
    readonly told: string;
    readonly approving: boolean;
    readonly by?: string;
  },
) => {
  const byClause = args.by ? ", answeredBy = :by" : "";
  const okClause = args.approving ? ", planApproved = :ok" : "";
  const baseValues = { ":a": args.told, ":expected": args.expectedState };
  const withBy = args.by ? { ...baseValues, ":by": args.by } : baseValues;
  const values = args.approving ? { ...withBy, ":ok": true } : withBy;

  return new UpdateCommand({
    TableName: ctx.tableName,
    Key: key.assignment(args.assignmentId),
    UpdateExpression: `SET answer = :a${byClause}${okClause}`,
    ConditionExpression: conditionForState(args.expectedState),
    ExpressionAttributeNames: { "#state": "state" },
    ExpressionAttributeValues: values,
  });
};

export const answerLiveWait = async (
  ctx: CoordinatorContext,
  args: {
    readonly active: AssignmentRecord;
    readonly text: string;
    readonly by?: string;
  },
): Promise<"live" | undefined> => {
  const { approving, told } = resolvePlanReply(args.active, args.text);

  const expectedState =
    args.active.state === "reconciliation_required"
      ? "reconciliation_required"
      : "waiting_for_input";

  const updated = await tryConditional(() =>
    ctx.client.send(
      buildLiveAnswerCommand(ctx, {
        assignmentId: args.active.assignmentId,
        expectedState,
        told,
        approving,
        by: args.by,
      }),
    ),
  );

  if (!updated) {
    return undefined;
  }

  if (approving) {
    await recordApproval(ctx, args.active, args.by);
  }

  return "live";
};
