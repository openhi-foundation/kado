import { z } from "zod";

/** A short name for a kind of artifact, such as "design-brief". */
export const ArtifactKind = z
  .string()
  .regex(/^[a-z][a-z0-9._-]{0,63}$/i, "a short name");

/**
 * Something a run produced that isn't a change to a repository: a document,
 * report, plan, dataset, image, or any other output. Small artifacts carry
 * their content; larger ones name where to read it.
 *
 * This is the generic artifact contract. A workflow run returns these as
 * `WorkflowArtifact`, and a worker's result carries its artifact on
 * `Outcome.artifact`, so work that never touches git needs no branch, commit
 * or bundle.
 */
export const Artifact = z.strictObject({
  /** Stable within a run, so a repeated report replaces rather than adds. */
  id: z.string().min(1).max(100),
  kind: ArtifactKind,
  title: z.string().max(200).default(""),
  format: z.enum(["markdown", "text", "json"]).default("markdown"),
  /** The content itself, when small. */
  content: z.string().max(200_000).optional(),
  /** Or where to read it. */
  url: z.url().optional(),
});
export type Artifact = z.infer<typeof Artifact>;
