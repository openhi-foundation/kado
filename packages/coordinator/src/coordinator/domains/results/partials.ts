import type {
  GuardDenial,
  ReconcileRequest,
  ResultRequest,
} from "@kado/protocol";
import {
  MAX_LOST_ATTEMPTS,
  MAX_TIME_LIMIT_HANDBACKS,
} from "../../../substrate/types/assignment";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { WorkspaceChanges } from "../../../substrate/types/common";
import type { WorkerRecord } from "../../../substrate/types/org";
import { carryOver } from "../../../substrate/utils/takeover";
import { putCommitPair, uploadWorkspaceBundle } from "./bundles";
import type { FinishedResult, PartialUpload, ReconcileContext } from "./types";

const draftNote = (request: ReconcileRequest) =>
  request.partial ? "; the draft PR has what it got done" : "";

export const stopReasonForHandback = (
  request: ReconcileRequest,
  timeLimits: number,
  lost: number,
): string | undefined => {
  if (request.handback === "time_limit") {
    return timeLimits >= MAX_TIME_LIMIT_HANDBACKS
      ? `It ran past its time limit ${timeLimits} times without finishing, so I stopped${draftNote(request)}. The task may be too big for one run: split it, or say what to focus on and I'll try again.`
      : undefined;
  }

  if (request.handback) {
    return undefined;
  }

  return lost >= MAX_LOST_ATTEMPTS
    ? `The machine running this stopped before it finished ${lost} times in a row, so I stopped retrying${draftNote(request)}. Something in the task may be taking the machine down (a build or test that runs out of memory, for example). Say what to avoid or focus on and I'll try again.`
    : undefined;
};

const stoppedOptionalFields = (ctx: ReconcileContext) => ({
  ...(ctx.request.partial ? { commits: ctx.request.partial } : undefined),
  ...(ctx.request.workspacePartials?.length
    ? { workspaceCommits: ctx.request.workspacePartials }
    : undefined),
  ...(ctx.usage ? { usage: ctx.usage } : undefined),
});

export const buildStoppedResult = (
  worker: WorkerRecord,
  ctx: ReconcileContext,
  stopFor: string,
): FinishedResult => ({
  attemptId: ctx.request.attemptId,
  outcome: { kind: "agent_failed", summary: stopFor },
  provenance: {
    agent: ctx.assignment.agentProfile ?? "agent",
    workerId: worker.workerId,
    workerVersion: worker.versions.worker,
  },
  ...stoppedOptionalFields(ctx),
});

const uploadPrimaryPartial = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  request: ReconcileRequest,
): Promise<PartialUpload | undefined> => {
  if (!request.partial) {
    return undefined;
  }

  const base = `partial/${assignmentId}/${request.attemptId}`;

  const { commitsRef, changesRef } = await putCommitPair(
    ctx,
    { bundle: `${base}.bundle`, changes: `${base}.json` },
    request.partial,
  );

  return {
    commitsRef,
    changesRef,
    headSha: request.partial.headSha,
    baseSha: request.partial.baseSha,
  };
};

export const uploadPartialArtifacts = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  request: ReconcileRequest,
) => {
  const base = `partial/${assignmentId}/${request.attemptId}`;
  const partial = await uploadPrimaryPartial(ctx, assignmentId, request);

  const partialWorkspace = await Promise.all(
    (request.workspacePartials ?? []).map((upload) =>
      uploadWorkspaceBundle(ctx, {
        keysFor: (slug) => ({
          bundle: `${base}/${slug}.bundle`,
          changes: `${base}/${slug}.json`,
        }),
        upload,
      }),
    ),
  );

  return { partial, partialWorkspace };
};

export const buildContinueFrom = (args: {
  readonly repository: string;
  readonly partial: PartialUpload | undefined;
  readonly partialWorkspace: ReadonlyArray<WorkspaceChanges>;
  readonly earlier: ReconcileContext["assignment"]["continueFrom"];
}) => {
  const primary = args.partial
    ? [
        {
          repository: args.repository,
          headSha: args.partial.headSha,
          baseSha: args.partial.baseSha,
          commitsRef: args.partial.commitsRef,
        },
      ]
    : [];

  const secondary = args.partialWorkspace.map((w) => ({
    repository: w.repository,
    headSha: w.headSha,
    baseSha: w.baseSha,
    commitsRef: w.commitsRef,
  }));

  return carryOver([...primary, ...secondary], args.earlier);
};

const guardStopSummary = (denied: GuardDenial): string => {
  const target = denied.action.target ? ` (${denied.action.target})` : "";
  const remedy = denied.remedy ? ` ${denied.remedy}` : "";
  const question = `Question: Kado's guard refused ${denied.action.tool}${target} under its ${denied.rule} rule: ${denied.reason}${remedy} My work so far is saved; reply here to carry on.`;

  return `I stopped: Kado's guard refused ${denied.action.tool}${target}.\n\n${question.replaceAll(/\s+/g, " ").trim()}`;
};

export const stoppedOutcome = (
  assignment: ReconcileContext["assignment"],
): ResultRequest["outcome"] | undefined => {
  if (assignment.cancelRequested === true) {
    return { kind: "canceled", summary: "canceled" };
  }

  if (assignment.guardDenied) {
    return {
      kind: "needs_permission",
      summary: guardStopSummary(assignment.guardDenied),
    };
  }

  return undefined;
};
