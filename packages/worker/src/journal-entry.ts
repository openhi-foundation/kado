import {
  AssignmentSpec,
  Lease,
  ReconcileResponse,
  ResultRequest,
  Usage,
} from "@kado/protocol";
import { z } from "zod";

/** One of the workspace's other repositories, checked out for the run. */
const OtherWorkspace = z.object({
  repository: z.string(),
  repoPath: z.string(),
  workdir: z.string(),
  branch: z.string(),
  baseSha: z.string(),
});

/** Work in progress saved in one of the workspace's other repositories. */
const OtherPartial = z.object({
  repository: z.string(),
  headSha: z.string(),
  branch: z.string(),
  baseSha: z.string(),
  bundlePath: z.string(),
  changesPath: z.string(),
});

/**
 * One line per step of an attempt, written before the step's effect is relied
 * on. After a crash or sleep, the journal says how far the attempt got.
 */
export const JournalEntry = z.discriminatedUnion("step", [
  z.object({
    step: z.literal("claimed"),
    assignment: AssignmentSpec,
    lease: Lease,
  }),
  z.object({ step: z.literal("started") }),
  OtherWorkspace.omit({ repository: true }).extend({
    step: z.literal("workspace_ready"),
  }),
  z.object({
    /** The workspace's other repositories, and the folder holding them. */
    step: z.literal("workspace_others_ready"),
    projectDir: z.string(),
    others: z.array(OtherWorkspace),
  }),
  z.object({
    step: z.literal("agent_finished"),
    status: z.string(),
    summary: z.string(),
    /** What the agent's runs cost so far, for a handback to report. */
    usage: Usage.optional(),
  }),
  z.object({
    step: z.literal("result_ready"),
    result: ResultRequest.omit({ commits: true }),
    bundlePath: z.string().optional(),
    headSha: z.string().optional(),
    branch: z.string().optional(),
    baseSha: z.string().optional(),
  }),
  z.object({ step: z.literal("result_uploaded"), state: z.string() }),
  z.object({ step: z.literal("lost_lease"), reason: z.string() }),
  z.object({
    step: z.literal("interrupted"),
    reason: z.string(),
    /** Why: the machine shutting down, or the run's time limit. */
    handback: z.enum(["shutdown", "time_limit"]).optional(),
    /** Work in progress saved before handing back, when there was any. */
    partial: OtherPartial.pick({
      headSha: true,
      branch: true,
      baseSha: true,
    }).optional(),
    /** The same for each of the workspace's other repositories. */
    partialOthers: z.array(OtherPartial).optional(),
  }),
  z.object({
    step: z.literal("reconciled"),
    decision: ReconcileResponse.shape.decision,
  }),
]);
export type JournalEntry = z.infer<typeof JournalEntry>;

/** A journal line: the entry and when it was written. */
export const JournalRecord = JournalEntry.and(z.object({ at: z.string() }));
export type JournalRecord = z.infer<typeof JournalRecord>;
