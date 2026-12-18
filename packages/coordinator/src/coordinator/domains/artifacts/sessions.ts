import type { LeaseRef, PartialDownload, SessionUpload } from "@kado/protocol";
import { SessionDownload } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { ArtifactStore } from "../../../artifacts";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { newId } from "../../../ids";
import { key } from "../../../table";
import { auditTaskWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { jsonStringOf } from "../../../substrate/types/common";
import type { WorkerRecord } from "../../../substrate/types/org";
import { fence, isOwnedActiveLease, staleOwner } from "../execution/fencing";
import { requireActiveLease } from "../execution/leases";
import { getAssignment } from "../tasks/queries";

const hasActiveLease = (args: {
  readonly assignment: AssignmentRecord | undefined;
  readonly worker: WorkerRecord;
  readonly lease: LeaseRef;
  readonly now: Date;
}): boolean =>
  Boolean(
    args.assignment &&
    isOwnedActiveLease(args.assignment, args.worker.workerId, args.now) &&
    args.assignment.currentAttemptId === args.lease.attemptId &&
    args.assignment.generation === args.lease.generation,
  );

const writeSessionRef = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly upload: SessionUpload;
    readonly ref: string;
  },
): Promise<void> => {
  const f = fence(args.worker, args.upload);

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.assignment(args.assignmentId),
        UpdateExpression:
          "SET sessionRef = :ref, sessionAgent = :agent, sessionId = :sid",
        ConditionExpression: `${f.condition} AND leaseExpiresAt > :now`,
        ExpressionAttributeNames: f.names,
        ExpressionAttributeValues: {
          ...f.values,
          ":ref": args.ref,
          ":agent": args.upload.agent,
          ":sid": args.upload.sessionId,
          ":now": ctx.now().toISOString(),
        },
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw await staleOwner(ctx, args.assignmentId);
    }

    throw error;
  }
};

export const putSession = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly upload: SessionUpload;
  },
): Promise<void> => {
  await auditTaskWrite(ctx, "putSession", args.assignmentId);

  const assignment = await getAssignment(ctx, args.assignmentId);

  if (
    !hasActiveLease({
      assignment,
      worker: args.worker,
      lease: args.upload,
      now: ctx.now(),
    })
  ) {
    throw await staleOwner(ctx, args.assignmentId);
  }

  const ref = await ctx.artifacts.put(
    `sessions/${args.assignmentId}/${args.upload.attemptId}-${newId("ses")}.json`,
    Buffer.from(
      JSON.stringify({
        agent: args.upload.agent,
        sessionId: args.upload.sessionId,
        files: args.upload.files,
        phaseId: args.upload.phaseId,
        cycle: args.upload.cycle,
      } satisfies SessionDownload),
    ),
  );

  await writeSessionRef(ctx, { ...args, ref });
};

const storedSession = jsonStringOf(SessionDownload);

const readSession = async (
  artifacts: ArtifactStore,
  ref: string,
): Promise<SessionDownload> =>
  storedSession.decode((await artifacts.get(ref)).toString("utf8"));

export const getSession = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<SessionDownload> => {
  const assignment = await requireActiveLease(ctx, worker, assignmentId);
  const sessionFrom = assignment.resume?.sessionFrom;
  const from = sessionFrom ? await getAssignment(ctx, sessionFrom) : undefined;

  if (!from?.sessionRef) {
    throw new CoordinatorError("not_found", "no saved session");
  }

  return readSession(ctx.artifacts, from.sessionRef);
};

export const getPartial = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly repository: string;
  },
): Promise<PartialDownload> => {
  const assignment = await requireActiveLease(
    ctx,
    args.worker,
    args.assignmentId,
  );

  const saved = assignment.continueFrom?.find(
    (c) => c.repository === args.repository,
  );

  if (!saved) {
    throw new CoordinatorError("not_found", "no saved work");
  }

  return {
    repository: args.repository,
    headSha: saved.headSha,
    baseSha: saved.baseSha,
    bundleBase64: (await ctx.artifacts.get(saved.commitsRef)).toString(
      "base64",
    ),
  };
};

export const sessionOf = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
) =>
  assignment.sessionRef
    ? readSession(ctx.artifacts, assignment.sessionRef)
    : undefined;
