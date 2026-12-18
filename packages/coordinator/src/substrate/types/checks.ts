import { z } from "zod";

/** A required check that failed, and where Actions keeps its job and run. */
export const FailedCheck = z.object({
  name: z.string(),
  jobId: z.number().optional(),
  runId: z.number().optional(),
  url: z.string().optional(),
  startedAt: z.string().optional(),
});
export type FailedCheck = z.infer<typeof FailedCheck>;

/**
 * Whether a Kado PR is validated, worked out from the repository's
 * required checks and their results on the PR's head commit. Pure, so the
 * same inputs always give the same answer however often it's asked.
 */

export const Checks = z.union([
  z.literal("none"),
  z.object({ draft: z.array(z.string()), ready: z.array(z.string()) }),
]);
export type Checks = z.infer<typeof Checks>;
