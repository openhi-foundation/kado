import type {
  AttachmentDownload,
  PartialDownload,
  SessionDownload,
  SessionUpload,
  UploadSlot,
} from "@kado/protocol";
import type { FoundImage, saveImages, SkippedFile } from "../../attachments";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { StoredAttachment } from "../../substrate/types/common";
import type { WorkerRecord } from "../../substrate/types/org";
import {
  getPartial as fetchPartial,
  getSession as fetchSession,
  putSession as saveSession,
  sessionOf as fetchSessionOf,
} from "../domains/artifacts/sessions";
import {
  getAttachment as fetchAttachment,
  keepImages as filterImages,
  readUpload as readUploadedText,
  readWorkerUpload as readWorkerUploadedText,
  stageDownload as presignDownload,
  uploadSlot as issueUploadSlot,
} from "../domains/artifacts/uploads";
import type { FacadeMethods } from "./groups/receiver";

export const artifactMethods = {
  /** Keep the agent's session from a run that stopped to ask a question. */
  putSession(
    worker: WorkerRecord,
    assignmentId: string,
    upload: SessionUpload,
  ): Promise<void> {
    return saveSession(this.ctx, { worker, assignmentId, upload });
  },

  /** The saved session a resumed assignment continues, for its worker. */
  getSession(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<SessionDownload> {
    return fetchSession(this.ctx, worker, assignmentId);
  },

  /**
   * An earlier attempt's work in progress in one repository, for the worker
   * now holding the assignment.
   */
  getPartial(
    worker: WorkerRecord,
    assignmentId: string,
    repository: string,
  ): Promise<PartialDownload> {
    return fetchPartial(this.ctx, {
      worker,
      assignmentId,
      repository,
    });
  },

  keepImages(
    found: ReadonlyArray<FoundImage>,
    log?: Parameters<typeof saveImages>[3],
    skipped?: Array<SkippedFile>,
  ): Promise<Array<StoredAttachment>> {
    return filterImages(this.artifacts, { found, log, skipped });
  },

  /**
   * Somewhere for the worker running an assignment to put a request body
   * too big to send through the API, such as a large run's commits.
   */
  uploadSlot(worker: WorkerRecord, assignmentId: string): Promise<UploadSlot> {
    return issueUploadSlot(this.ctx, worker, assignmentId);
  },

  /** A request body the worker put in its upload slot. */
  readUpload(
    assignmentId: string,
    ref: string,
    worker?: WorkerRecord,
  ): Promise<string> {
    return worker
      ? readWorkerUploadedText(this.ctx, { worker, assignmentId, ref })
      : readUploadedText(this.artifacts, assignmentId, ref);
  },

  /**
   * A response too big to send through the API, kept for a few minutes
   * where the worker can fetch it; smaller ones go as they are.
   */
  stageDownload<T>(
    assignmentId: string,
    body: T,
  ): Promise<T | { $download: string }> {
    return presignDownload(this.artifacts, assignmentId, body);
  },

  /** One of an assignment's images, for the worker running it. */
  getAttachment(
    worker: WorkerRecord,
    assignmentId: string,
    index: number,
  ): Promise<AttachmentDownload> {
    return fetchAttachment(this.ctx, {
      worker,
      assignmentId,
      index,
    });
  },

  /** Which saved session an assignment kept, if any. */
  sessionOf(
    assignment: AssignmentRecord,
  ): Promise<SessionDownload | undefined> {
    return fetchSessionOf(this.ctx, assignment);
  },
} satisfies FacadeMethods;
