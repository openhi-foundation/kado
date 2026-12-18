import type { AssignmentSpec } from "@kado/protocol";
import { sha256 } from "../../../ids";
import type { roleOfWork, RunPick } from "../../../roles";
import { INDEX, key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { WorkerRecord } from "../../../substrate/types/org";

interface ClaimTxArgs {
  readonly candidate: AssignmentRecord;
  readonly worker: WorkerRecord;
  readonly attemptId: string;
  readonly notesSecret: string;
  readonly generation: number;
  readonly nowIso: string;
  readonly expiresAt: string;
  readonly role: ReturnType<typeof roleOfWork>;
  readonly picked: RunPick;
  readonly runModel: string | undefined;
  readonly member: boolean;
}

const buildAttemptItem = (args: ClaimTxArgs) => {
  const base = {
    ...key.attempt(args.candidate.assignmentId, args.attemptId),
    type: "attempt",
    assignmentId: args.candidate.assignmentId,
    attemptId: args.attemptId,
    workerId: args.worker.workerId,
    generation: args.generation,
    claimedAt: args.nowIso,
    notesTokenHash: sha256(args.notesSecret),
    role: args.role.name,
    roleName: args.role.displayName,
    agent: args.picked.agent,
  };

  const withModelName = args.picked.model
    ? { ...base, modelName: args.picked.model.name }
    : base;

  return args.runModel
    ? { ...withModelName, model: args.runModel }
    : withModelName;
};

const buildAssignmentLeaseUpdate = (
  deps: CoordinatorContext,
  args: ClaimTxArgs,
) => ({
  Update: {
    TableName: deps.tableName,
    Key: key.assignment(args.candidate.assignmentId),
    UpdateExpression:
      "SET #state = :claimed, generation = :next, leaseOwner = :w, leaseExpiresAt = :exp, currentAttemptId = :att, updatedAt = :now, gsi1pk = :leased, gsi1sk = :lsk, leaseRole = :role, leaseAgent = :agent, leaseModel = :model, byMember = :member",
    ConditionExpression: "#state = :queued AND generation = :gen",
    ExpressionAttributeNames: { "#state": "state" },
    ExpressionAttributeValues: {
      ":claimed": "claimed",
      ":queued": "queued",
      ":gen": args.candidate.generation,
      ":next": args.generation,
      ":w": args.worker.workerId,
      ":exp": args.expiresAt,
      ":att": args.attemptId,
      ":now": args.nowIso,
      ":leased": INDEX.leased,
      ":lsk": `${args.expiresAt}#${args.candidate.assignmentId}`,
      ":role": args.role.name,
      ":agent": args.picked.agent,
      ":model": args.runModel ?? null,
      ":member": args.member,
    },
  },
});

export const buildClaimTxItems = (
  deps: CoordinatorContext,
  args: ClaimTxArgs,
) => [
  buildAssignmentLeaseUpdate(deps, args),
  { Put: { TableName: deps.tableName, Item: buildAttemptItem(args) } },
];

const applyQaAndAttachments = (
  spec: AssignmentSpec,
  candidate: AssignmentRecord,
): void => {
  if (candidate.attachments?.length) {
    spec.attachments = candidate.attachments.map(
      ({ name, mimeType, size, from }) => ({ name, mimeType, size, from }),
    );
  }

  if (candidate.qaPlan) {
    spec.qaPlan = candidate.qaPlan.notes
      ? { steps: [...candidate.qaPlan.steps], notes: candidate.qaPlan.notes }
      : { steps: [...candidate.qaPlan.steps] };
  }
};

export const applyCandidateContext = (
  spec: AssignmentSpec,
  candidate: AssignmentRecord,
): void => {
  if (candidate.workspace?.length) {
    spec.workspace = [...candidate.workspace];
  }

  if (candidate.continueFrom?.length) {
    spec.continueFrom = candidate.continueFrom.map((c) => ({
      repository: c.repository,
      headSha: c.headSha,
      baseSha: c.baseSha,
    }));
  }

  applyQaAndAttachments(spec, candidate);
};

export const applyClaimResumeAndMerge = (
  spec: AssignmentSpec,
  candidate: AssignmentRecord,
): void => {
  if (candidate.source.context?.mergeBase) {
    spec.mergeBase = String(candidate.source.context.mergeBase);
  }

  if (candidate.resume) {
    spec.resume = {
      question: candidate.resume.question,
      answer: candidate.resume.answer,
      diffBase: candidate.resume.diffBase,
      agent: candidate.resume.agent,
      sessionId: candidate.resume.sessionId,
      hasSession: candidate.resume.hasSession,
    };
  }
};
