import type { OutcomeKind, ResultResponse } from "@kado/protocol";
import { classifyOutcome } from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { juniorFailure } from "../../../substrate/utils/takeover";
import { spendAdd } from "../spend/metering";
import { getAssignment } from "../tasks/queries";
import {
  filterScreenshots,
  maybeRecordLocalOutcome,
  uploadAttemptArtifacts,
} from "./bundles";
import type { FinishPlan, FinishTxItems } from "./finish-updates";
import {
  GUARD_BLOCKED,
  buildAttemptResultUpdate,
  buildFinishOutbox,
  resolveAssignmentUpdate,
  sendFinishTx,
} from "./finish-updates";
import { isSameAttempt } from "./assignment-transitions";
import type { FinishAttemptArgs } from "./types";

type UploadedAttempt = Awaited<ReturnType<typeof uploadAttemptArtifacts>>;

const prepareFinishTx = async (
  ctx: CoordinatorContext,
  args: FinishAttemptArgs,
  state: {
    readonly assignment: AssignmentRecord;
    readonly uploaded: UploadedAttempt;
  },
) => {
  const { assignment, uploaded } = state;

  const plan: FinishPlan = {
    assignment,
    classification: classifyOutcome(args.result.outcome),
    takeover: juniorFailure(assignment, args.result.outcome),
    now: ctx.now().toISOString(),
  };

  const assignmentUpdate = await resolveAssignmentUpdate(ctx, args, plan);

  return {
    classification: plan.classification,
    takeover: plan.takeover,
    items: [
      assignmentUpdate,
      buildAttemptResultUpdate(ctx, {
        assignment,
        result: args.result,
        uploaded,
        screenshots: filterScreenshots(ctx, assignment, args.result),
        now: plan.now,
      }),
      spendAdd(ctx, {
        repository: assignment.repository,
        usage: args.result.usage,
        now: plan.now,
      }),
      buildFinishOutbox(ctx, plan),
    ] satisfies FinishTxItems,
  };
};

const assertOutcomeAllowed = (
  assignment: AssignmentRecord,
  outcomeKind: OutcomeKind,
): void => {
  if (assignment.guardDenied && GUARD_BLOCKED.has(outcomeKind)) {
    throw new CoordinatorError(
      "forbidden",
      `guard denied ${assignment.guardDenied.rule}; cannot finish with ${outcomeKind}`,
    );
  }
};

type PreparedFinish = Awaited<ReturnType<typeof prepareFinishTx>>;

const canRetryStoppedTakeover = (
  takeover: string | undefined,
  latest: AssignmentRecord | undefined,
): latest is AssignmentRecord =>
  Boolean(
    takeover &&
    latest &&
    (latest.cancelRequested || latest.guardDenied !== undefined),
  );

const resolveFinishConflict = async (
  ctx: CoordinatorContext,
  args: FinishAttemptArgs,
  state: {
    readonly assignment: AssignmentRecord;
    readonly uploaded: UploadedAttempt;
    readonly prepared: PreparedFinish;
  },
): Promise<{
  readonly assignment: AssignmentRecord;
  readonly prepared: PreparedFinish;
  readonly conflicted?: ResultResponse;
}> => {
  const latest = await getAssignment(ctx, args.assignmentId);

  if (isSameAttempt(state.assignment, latest)) {
    assertOutcomeAllowed(latest, args.result.outcome.kind);
  }

  if (!canRetryStoppedTakeover(state.prepared.takeover, latest)) {
    return { ...state, conflicted: await args.onConflict() };
  }

  const retried = await prepareFinishTx(ctx, args, {
    assignment: latest,
    uploaded: state.uploaded,
  });

  return (await sendFinishTx(ctx, retried.items))
    ? { assignment: latest, prepared: retried }
    : { ...state, conflicted: await args.onConflict() };
};

export const finishAttempt = async (
  ctx: CoordinatorContext,
  args: FinishAttemptArgs,
): Promise<ResultResponse> => {
  const assignment = await getAssignment(ctx, args.assignmentId);

  if (!assignment) {
    throw new CoordinatorError(
      "not_found",
      `no assignment ${args.assignmentId}`,
    );
  }

  assertOutcomeAllowed(assignment, args.result.outcome.kind);

  const uploaded = await uploadAttemptArtifacts(
    ctx,
    args.assignmentId,
    args.result,
  );

  const initial = await prepareFinishTx(ctx, args, { assignment, uploaded });

  const settled = (await sendFinishTx(ctx, initial.items))
    ? { assignment, prepared: initial }
    : await resolveFinishConflict(ctx, args, {
        assignment,
        uploaded,
        prepared: initial,
      });

  if (settled.conflicted) {
    return settled.conflicted;
  }

  const { classification, takeover } = settled.prepared;

  await maybeRecordLocalOutcome(ctx, {
    assignment: settled.assignment,
    outcome: args.result.outcome,
    takeover,
  });

  return {
    state: takeover ? "queued" : classification.state,
    duplicate: false,
  };
};
