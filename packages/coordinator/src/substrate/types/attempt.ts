import {
  ResultRequest,
  Screenshot,
  StoredPhaseEvidenceReceipt,
  Usage,
} from "@kado/protocol";
import { z } from "zod";
import { WorkspaceChanges } from "./common";

export const AttemptRecord = z.object({
  assignmentId: z.string(),
  attemptId: z.string(),
  workerId: z.string(),
  generation: z.number(),
  claimedAt: z.string(),
  /** The notes lookup token's hash; the token itself is never stored. */
  notesTokenHash: z.string().optional(),
  result: ResultRequest.shape.outcome.optional(),
  provenance: ResultRequest.shape.provenance.optional(),
  /** Ids of the steering messages the agent was handed while it ran. */
  steeringDelivered: z.array(z.string()).optional(),
  /** Phase-gated loop execution receipts (SHA-256 tree hash + check statuses). */
  phaseReceipts: z.array(StoredPhaseEvidenceReceipt).max(100).optional(),
  /** The pictures the run generated, when it did. */
  images: z.object({ count: z.number(), costUsd: z.number() }).nullish(),
  commitsRef: z.string().nullish(),
  changesRef: z.string().nullish(),
  /** Work in progress saved when this attempt was handed back unfinished. */
  partialCommitsRef: z.string().optional(),
  partialChangesRef: z.string().optional(),
  partialHeadSha: z.string().optional(),
  baseSha: z.string().nullish(),
  headSha: z.string().nullish(),
  branch: z.string().nullish(),
  /** Changes in the workspace's other repositories. */
  workspaceChanges: z.array(WorkspaceChanges).optional(),
  /** Their work in progress, when this attempt was handed back unfinished. */
  partialWorkspace: z.array(WorkspaceChanges).optional(),
  /** A QA run's screenshots, in its upload slots until delivery posts them. */
  screenshots: z.array(Screenshot).optional(),
  finishedAt: z.string().optional(),
  abandonedAt: z.string().optional(),
  /** What the run used, when its worker said. */
  usage: Usage.nullish(),
  /** When the run was counted toward its organization's monthly spend. */
  countedAt: z.string().optional(),
  /**
   * The role it was taken in and its display name, the agent the
   * coordinator picked, and the local model it ran on.
   */
  role: z.string().optional(),
  roleName: z.string().optional(),
  agent: z.string().optional(),
  /** The organization's model it ran on, by name, and the model's id. */
  modelName: z.string().optional(),
  model: z.string().optional(),
});

export type AttemptRecord = z.infer<typeof AttemptRecord>;
