import { z } from "zod";

/**
 * Open Memory Protocol (editors' draft v0.6, not adopted): the shapes Kado
 * exports and imports. https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol
 * Unknown fields are kept, as the draft asks; Kado's own go under `kado`.
 */
export const OMP_PROTOCOL_VERSION = "0.6";

/** The most memories one import may carry. */
export const MAX_IMPORT_MEMORIES = 500;

export const OmpProvenance = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["human", "agent", "system"]),
    contribution: z.string().optional(),
    ai_usage: z.string().optional(),
    name: z.string().optional(),
    at: z.string().optional(),
    /** Proposed in the draft (not adopted): the person answerable for it. */
    accountable: z.boolean().optional(),
  })
  .passthrough();
export type OmpProvenance = z.infer<typeof OmpProvenance>;

/** One memory object. Imports are checked one by one, so this is loose. */
export const OmpMemory = z
  .object({
    identifier: z.string(),
    rev: z.string().optional(),
    protocol_version: z.string().optional(),
    media_type: z.string(),
    scope: z.array(z.string()).optional(),
    created_at: z.string(),
    updated_at: z.string().optional(),
    version: z.union([z.string(), z.number()]).optional(),
    checksum: z.string().optional(),
    provenance: z.array(OmpProvenance).optional(),
    stub: z.boolean().optional(),
    body_encoding: z.string().optional(),
    body: z.string(),
    /** Kado-only details: note kind, subject, status, digest data. */
    kado: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type OmpMemory = z.infer<typeof OmpMemory>;

/** A forgotten memory: never carries its content. */
export const OmpTombstone = z
  .object({
    identifier: z.string(),
    rev: z.string().optional(),
    origin: z.string().optional(),
    checksum: z.string().optional(),
    forgotten_at: z.string().optional(),
    reason: z
      .enum(["user_request", "legal", "retention_expiry", "error"])
      .optional(),
    provenance: z.array(OmpProvenance).optional(),
  })
  .passthrough();
export type OmpTombstone = z.infer<typeof OmpTombstone>;

export const OmpManifest = z
  .object({
    protocol_version: z.string(),
    origin: z.string().min(1),
    origin_name: z.string().optional(),
    exported_at: z.string(),
    selection: z.enum(["snapshot", "selection", "history"]).optional(),
    intent: z.enum(["copy", "move", "federation"]),
    media_types: z.array(z.string()).optional(),
    extensions_required: z.array(z.string()).optional(),
  })
  .passthrough();
export type OmpManifest = z.infer<typeof OmpManifest>;

/** The inline exchange form: a manifest with its memories and tombstones. */
export const OmpExchange = z
  .object({
    manifest: OmpManifest,
    memories: z.array(z.unknown()).max(MAX_IMPORT_MEMORIES),
    tombstones: z
      .array(z.unknown())
      .max(MAX_IMPORT_MEMORIES * 10)
      .optional(),
  })
  .passthrough();
export type OmpExchange = z.infer<typeof OmpExchange>;

/**
 * What happened to each imported memory. `accepted` means it was taken in as
 * a proposal, which a person still has to accept; `transformed` means it was
 * taken in changed (the reason says how); `rejected` means it wasn't taken.
 */
export interface ImportReceiptEntry {
  readonly identifier: string;
  readonly version?: string | number;
  readonly status: "accepted" | "transformed" | "rejected";
  /** The proposal's id, for accepted and transformed. */
  readonly proposal?: string;
  readonly reason?: string;
}

export interface ImportReceipt {
  readonly origin: string;
  readonly imported_at: string;
  readonly accepted: number;
  readonly transformed: number;
  readonly rejected: number;
  readonly entries: ReadonlyArray<ImportReceiptEntry>;
}

/** What `export` returns: the exchange, plus what was left out and why. */
export interface OmpExport extends OmpExchange {
  readonly omitted?: ReadonlyArray<{
    readonly id: string;
    readonly reason: string;
  }>;
}
