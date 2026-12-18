import { z } from "zod";

/**
 * What Kado knows about an organization it serves: who to ask, who owns
 * what, which checks flake, and how to test its work. Operators write
 * notes, Kado learns some from GitHub events, and agents propose them,
 * except testing notes from QA runs, which count at once.
 */

export const NOTE_KINDS = [
  "person",
  "area",
  "flaky",
  "digest",
  "testing",
  "goal",
  "constraint",
  "decision",
  "owner",
] as const;
export const NoteKind = z.enum(NOTE_KINDS);
export type NoteKind = z.infer<typeof NoteKind>;

/**
 * What people state once and the factory applies from then on: a goal, a
 * constraint, a decision (with what it supersedes), who owns or approves
 * something. A person's note outranks Kado's on the same subject.
 */
export const STATEMENT_KINDS = [
  "goal",
  "constraint",
  "decision",
  "owner",
] as const;
export const StatementKind = z.enum(STATEMENT_KINDS);
export type StatementKind = z.infer<typeof StatementKind>;

/** Kinds an operator or an agent can write; digests come from compaction. */
export const WritableNoteKind = z.enum([
  "person",
  "area",
  "flaky",
  "testing",
  ...STATEMENT_KINDS,
]);

/**
 * `operator`: a person's note, which Kado never edits. `kado`: a note the Lead
 * or PM wrote and published itself. `agent`: a worker's proposal.
 */
export const NoteSource = z.enum(["operator", "learned", "agent", "kado"]);
export type NoteSource = z.infer<typeof NoteSource>;

/** What Kado saw a person do, for notes it learned. */
export const NoteRole = z.enum(["helper", "reviewer"]);
export type NoteRole = z.infer<typeof NoteRole>;

/** A repository's name within its organization, as GitHub writes it. */
export const RepoName = z.string().regex(/^[\w.-]+$/, "a repository name");

/** A GitHub login. */
export const Login = z
  .string()
  .regex(/^[a-z\d](?:[a-z\d-]{0,38})$/i, "a GitHub login");

export const MAX_NOTE_TEXT = 500;

export const OrgNote = z.object({
  id: z.string().min(1).max(64),
  owner: z.string().min(1),
  kind: NoteKind,
  /**
   * A login for people, a path or check name for areas and flakes, what is
   * tested (a product, an environment) for testing notes.
   */
  subject: z.string().min(1).max(200),
  /** The repository it's about; absent means the whole organization. */
  repository: RepoName.optional(),
  /**
   * The work item it's about, when it isn't tied to a repository. Memory
   * is not git-specific: a note can belong to any piece of work.
   */
  workItem: z.string().min(1).max(200).optional(),
  text: z.string().max(4000),
  source: NoteSource,
  /**
   * Agent proposals wait for an operator; everything else is active,
   * testing notes from QA runs included.
   */
  status: z.enum(["active", "proposed"]),
  role: NoteRole.optional(),
  /** Who said it, for a goal, constraint, decision or owner: a GitHub login. */
  by: Login.optional(),
  /** A link to where the person said it, such as a card or comment. */
  said: z.string().max(500).optional(),
  /** The run that wrote it, when Kado did. */
  run: z.string().max(200).optional(),
  /** The note a decision replaces; the older one stays, linked from this. */
  supersedes: z.string().max(64).optional(),
  /** Times Kado saw it, for learned notes. */
  count: z.number().int().nonnegative().default(1),
  /** The event that last confirmed it, such as a PR or issue URL. */
  link: z.string().optional(),
  /** The digest this one replaced, so a bad compaction can be undone. */
  previous: z.string().optional(),
  /** A digest covers learned notes last seen up to this time. */
  coveredUntil: z.string().optional(),
  /** The help request, PR or commit that last counted, so a retry doesn't again. */
  lastRef: z.string().optional(),
  /** Who accepted a proposal, and when: the accountable person. */
  acceptedBy: z.string().max(200).optional(),
  acceptedAt: z.string().optional(),
  /**
   * For a note imported as an Open Memory Protocol object: the exporting
   * store's origin, the memory's identifier and version there, its checksum,
   * its provenance (the exporter's claims, not verified), and when it came in.
   */
  origin: z.string().max(500).optional(),
  originId: z.string().max(500).optional(),
  originVersion: z.union([z.string().max(200), z.number()]).optional(),
  originChecksum: z.string().max(200).optional(),
  originProvenance: z.array(z.record(z.string(), z.unknown())).optional(),
  importedAt: z.string().optional(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
});
export type OrgNote = z.infer<typeof OrgNote>;

/** An operator's note, from `kado org note add`. */
export const AddNoteRequest = z
  .object({
    kind: WritableNoteKind,
    subject: z.string().min(1).max(200),
    repository: RepoName.optional(),
    workItem: z.string().min(1).max(200).optional(),
    text: z.string().min(1).max(MAX_NOTE_TEXT),
    by: Login.optional(),
    said: z.string().max(500).optional(),
    supersedes: z.string().max(64).optional(),
  })
  .strict();
export type AddNoteRequest = z.infer<typeof AddNoteRequest>;
