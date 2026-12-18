import type { AttachmentDownload, UploadSlot } from "@kado/protocol";
import { MAX_DIRECT_BYTES } from "@kado/protocol";
import type { ArtifactStore } from "../../../artifacts";
import type { FoundImage, SkippedFile } from "../../../attachments";
import { saveImages } from "../../../attachments";
import { CoordinatorError } from "../../../errors";
import { newId } from "../../../ids";
import { isOwnUpload } from "../../../screenshots";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredAttachment } from "../../../substrate/types/common";
import type { WorkerRecord } from "../../../substrate/types/org";
import { assertUploadWorkerAccess, leasedTo } from "../execution/fencing";
import { requireActiveLease } from "../execution/leases";

export const attachmentBytes = (
  artifacts: ArtifactStore,
  attachment: StoredAttachment,
): Promise<Buffer> => artifacts.get(attachment.ref);

export const keepImages = (
  artifacts: ArtifactStore,
  args: {
    readonly found: ReadonlyArray<FoundImage>;
    readonly log?: Parameters<typeof saveImages>[3];
    readonly skipped?: Array<SkippedFile>;
  },
): Promise<Array<StoredAttachment>> =>
  args.found.length
    ? saveImages(artifacts, newId("img"), args.found, args.log, args.skipped)
    : Promise.resolve([]);

export const uploadSlot = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<UploadSlot> => {
  await leasedTo(ctx, worker, assignmentId);

  if (!ctx.artifacts.presign) {
    throw new CoordinatorError("not_found", "send it inline here");
  }

  return ctx.artifacts.presign(
    `uploads/${assignmentId}/${newId("up")}.json`,
    "PUT",
    15 * 60,
  );
};

const hasUnsafePathPart = (value: string): boolean =>
  value.includes("..") || value.includes("\\") || value.includes("\0");

const isValidAssignmentId = (assignmentId: string): boolean =>
  assignmentId !== "" &&
  assignmentId !== "." &&
  !assignmentId.includes("/") &&
  !hasUnsafePathPart(assignmentId);

export const readUpload = async (
  artifacts: ArtifactStore,
  assignmentId: string,
  ref: string,
): Promise<string> => {
  if (
    !isValidAssignmentId(assignmentId) ||
    hasUnsafePathPart(ref) ||
    !isOwnUpload(ref, artifacts.uploadPrefix(assignmentId))
  ) {
    throw new CoordinatorError(
      "bad_request",
      "that upload isn't this assignment's",
    );
  }

  return (await artifacts.get(ref)).toString("utf8");
};

export const readWorkerUpload = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly ref: string;
  },
): Promise<string> => {
  await assertUploadWorkerAccess(ctx, args.worker, args.assignmentId);

  return readUpload(ctx.artifacts, args.assignmentId, args.ref);
};

export const stageDownload = async <T>(
  artifacts: ArtifactStore,
  assignmentId: string,
  body: T,
): Promise<T | { $download: string }> => {
  const text = JSON.stringify(body ?? {});

  if (text.length <= MAX_DIRECT_BYTES || !artifacts.presign) {
    return body;
  }

  const staged = `downloads/${assignmentId}/${newId("dl")}.json`;

  await artifacts.put(staged, Buffer.from(text));

  const { url } = await artifacts.presign(staged, "GET", 15 * 60);

  return { $download: url };
};

export const getAttachment = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly index: number;
  },
): Promise<AttachmentDownload> => {
  const assignment = await requireActiveLease(
    ctx,
    args.worker,
    args.assignmentId,
  );

  const found = assignment.attachments?.[args.index];

  if (!found) {
    throw new CoordinatorError("not_found", "no such attachment");
  }

  return {
    name: found.name,
    mimeType: found.mimeType,
    dataBase64: (await ctx.artifacts.get(found.ref)).toString("base64"),
  };
};
