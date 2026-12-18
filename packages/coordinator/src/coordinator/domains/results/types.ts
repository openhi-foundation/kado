import type {
  ReconcileRequest,
  ResultRequest,
  ResultResponse,
  Usage,
} from "@kado/protocol";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { WorkspaceChanges } from "../../../substrate/types/common";

export type FinishedResult = Omit<ResultRequest, "generation">;

export interface FinishAttemptArgs {
  readonly assignmentId: string;
  readonly result: FinishedResult;
  readonly condition: string;
  readonly names: Record<string, string>;
  readonly values: StoredTableItem;
  readonly onConflict: () => Promise<ResultResponse>;
}

export interface UploadedCommits {
  readonly commitsRef?: string;
  readonly changesRef?: string;
  readonly workspaceChanges: Array<WorkspaceChanges>;
}

export type PartialUpload = Readonly<
  Pick<WorkspaceChanges, "commitsRef" | "changesRef" | "headSha" | "baseSha">
>;

export interface ReconcileContext {
  readonly assignmentId: string;
  readonly assignment: AssignmentRecord;
  readonly request: ReconcileRequest;
  readonly usage: Usage | undefined;
  readonly condition: string;
  readonly names: Record<string, string>;
  readonly values: StoredTableItem;
}
