import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { OrgSettings, RateLookup, RoleDefinition } from "@kado/protocol";
import { AttachmentInfo, RepositorySettings } from "@kado/protocol";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts";
import type { KadoOrgScope } from "../../kado-orgs";
import type { AuditHook } from "../../regulated";
import { Checks, FailedCheck } from "./checks";

export interface CoordinatorOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly artifacts: ArtifactStore;
  readonly leaseMs?: number;
  readonly idlePollMs?: number;
  readonly now?: () => Date;
  /** Each organization's monthly cap in dollars until one is set for it. */
  readonly defaultMonthlyCapUsd?: number;
  /** A product's own roles, which every organization has beside Kado's built-ins. */
  readonly productRoles?: ReadonlyArray<RoleDefinition>;
  /**
   * The provider's published rates for each kind of token, to price what
   * a model used. Without them a cost is what the agent reported.
   */
  readonly rates?: RateLookup;
  /** Called before each read or write of tasks, leases, and budgets (ids only). */
  readonly audit?: AuditHook;
  /** Whether this coordinator handles protected data for store audit events. */
  readonly protectedData?: boolean;
}

export const SourceRef = z.object({
  kind: z.string(),
  deliveryId: z.string(),
  link: z.string().optional(),
  /** What the integration needs to reply, such as repository and issue. */
  context: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  checks: Checks.optional(),
  branchTypes: z.record(z.string(), z.string()).optional(),
  failedChecks: z.array(FailedCheck).readonly().optional(),
  allowed: z
    .object({ logins: z.array(z.string()), names: z.array(z.string()) })
    .optional(),
});

export type SourceRef = z.infer<typeof SourceRef>;

/** An image saved as an artifact, and what the worker is told about it. */
export const StoredAttachment = AttachmentInfo.safeExtend({ ref: z.string() });

export type StoredAttachment = z.infer<typeof StoredAttachment>;

/** Another repository in a run's workspace, at its own base. */
export const WorkspaceRepository = z.object({
  repository: z.string(),
  baseRef: z.string(),
  note: z.string(),
  /** Continuing saved work: what its changes are measured from. */
  diffBase: z.string().optional(),
});

export type WorkspaceRepository = z.infer<typeof WorkspaceRepository>;

/** A workspace repository's changes from one attempt. */
export const WorkspaceChanges = z.object({
  repository: z.string(),
  commitsRef: z.string(),
  changesRef: z.string(),
  baseSha: z.string(),
  headSha: z.string(),
  branch: z.string(),
});

export type WorkspaceChanges = z.infer<typeof WorkspaceChanges>;

/**
 * Conversation turns, or everything else (code, QA, review and compaction
 * runs), for counting a pool's work: slots kept for conversations count
 * them apart.
 */
export type WorkKind = "conversations" | "other";

/** Cards each worker may have in the working column at once. */
export const DRINKING_PER_WORKER = 2;

/** How full an organization's working column is, against its workers. */
export interface Drinking {
  /** Kado's issue work running, queued, or paused on a question. */
  readonly used: number;
  readonly limit: number;
}

export const RepositoryRecord = z.object({
  name: z.string(),
  settings: RepositorySettings,
  updatedAt: z.string(),
});

export type RepositoryRecord = z.infer<typeof RepositoryRecord>;

export type OrgSettingsReader = (
  owner: string,
  scope?: KadoOrgScope,
) => Promise<OrgSettings>;

export type RepositoryReader = (
  name: string,
) => Promise<RepositoryRecord | undefined>;

const parseJsonWithSchema = <Out>(
  schema: z.ZodType<Out, Out>,
  raw: string,
  ctx: z.core.ParsePayload<string>,
): Out => {
  try {
    const parsed = schema.safeParse(JSON.parse(raw));

    if (parsed.success) {
      return parsed.data;
    }

    ctx.issues.push({
      code: "custom",
      input: raw,
      message: z.prettifyError(parsed.error),
    });

    return z.NEVER;
  } catch (error) {
    ctx.issues.push({
      code: "invalid_format",
      format: "json",
      input: raw,
      message: error instanceof Error ? error.message : "invalid JSON",
    });

    return z.NEVER;
  }
};

/** Bidirectional codec between a JSON-encoded string and a typed schema. */
export const jsonStringOf = <Out>(schema: z.ZodType<Out, Out>) =>
  z.codec(z.string(), schema, {
    decode: (raw, ctx) => parseJsonWithSchema(schema, raw, ctx),
    encode: (value) => JSON.stringify(value),
  });
