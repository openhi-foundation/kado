import {
  ContainerStatus,
  LocalModelStatus,
  LocalOutcome,
  ModelSize,
  OrgWorkflows,
  PoolSettings,
  RoleDefinition,
  StoredOrgConfig,
  TaskSize,
  Versions,
  WorkerKind,
} from "@kado/protocol";
import { z } from "zod";

export const WorkerRecord = z.object({
  workerId: z.string(),
  machineName: z.string(),
  platform: z.string(),
  versions: Versions,
  /** Older records predate the field and are laptops. */
  kind: WorkerKind.optional(),
  /** Pool workers claim only their pool's work; others claim unrouted work. */
  poolId: z.string().optional(),
  slot: z.number().optional(),
  tokenHash: z.string(),
  revokedAt: z.string().optional(),
  enrolledAt: z.string(),
  /** Who enrolled it, for a computer an operator added to a pool. */
  enrolledBy: z.string().optional(),
  /** Organizations whose conversations this laptop answers, and when it last asked for work. */
  conversationsFor: z.array(z.string()).optional(),
  polledAt: z.string().optional(),
  /**
   * The pool an operator added this computer to: it takes that pool's work
   * for any of its owners' repositories, for roles at `levels`, and on its
   * own model when `local` isn't false. Never `poolId`, which only Kado's
   * own containers have, so it never gets QA logins.
   */
  memberOf: z.string().optional(),
  /** Model sizes. */
  levels: z.array(ModelSize).optional(),
  local: z.boolean().optional(),
  /** As the worker last said: its container runtime, which members need. */
  container: ContainerStatus.nullish(),
  /** As the worker last said: paused for other work, and its local model. */
  paused: z.boolean().optional(),
  pausedReason: z.string().optional(),
  localModel: LocalModelStatus.nullish(),
});

export type WorkerRecord = z.infer<typeof WorkerRecord>;

/** AWS resources the provisioner made for a pool, recorded as it makes them. */
export const PoolResources = z.object({
  roleArn: z.string().optional(),
  accessPointId: z.string().optional(),
  accessPointArn: z.string().optional(),
  /**
   * The pool's tool cache, through its own access point and mount, so the
   * agent can write to it without reaching the journals.
   */
  toolsAccessPointId: z.string().optional(),
  toolsAccessPointArn: z.string().optional(),
  secretArn: z.string().optional(),
  taskDefinitionArn: z.string().optional(),
  /** Image and size the task definition was registered for. */
  fingerprint: z.string().optional(),
  /**
   * Task definitions for roles' own images, by image: the same family,
   * another image, for containers started for those roles' work.
   */
  imageTaskDefinitions: z
    .record(z.string(), z.object({ arn: z.string(), fingerprint: z.string() }))
    .optional(),
  /** Worker id per slot; tokens live only in the pool's secret. */
  slotWorkers: z.record(z.string(), z.string()).optional(),
  /** Containers running at the provisioner's last pass. */
  running: z.number().optional(),
  checkedAt: z.string().optional(),
});

export type PoolResources = z.infer<typeof PoolResources>;

export const PoolRecord = PoolSettings.safeExtend({
  poolId: z.string(),
  /** "removing" until the provisioner has taken its resources down. */
  status: z.enum(["active", "removing"]),
  resources: PoolResources,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type PoolRecord = z.infer<typeof PoolRecord>;

/** One of an organization's roles, as set: its markdown and what Kado read from it. */
export const OrgRoleRecord = z.object({
  owner: z.string(),
  name: z.string(),
  /** The markdown as given, frontmatter and body. */
  text: z.string(),
  role: RoleDefinition,
  updatedAt: z.string(),
  /** Who set it: a GitHub login, or "admin" through the admin API. */
  updatedBy: z.string().optional(),
});

export type OrgRoleRecord = z.infer<typeof OrgRoleRecord>;

/** An organization's models and their settings, as set: the YAML and what Kado read from it. */
export const OrgModelsRecord = z.object({
  owner: z.string(),
  text: z.string(),
  config: StoredOrgConfig,
  updatedAt: z.string(),
  updatedBy: z.string().optional(),
});

export type OrgModelsRecord = z.infer<typeof OrgModelsRecord>;

/** An organization's workflow registry, as set: the text and what Kado read from it. */
export const OrgWorkflowsRecord = z.object({
  owner: z.string(),
  text: z.string(),
  config: OrgWorkflows,
  updatedAt: z.string(),
  updatedBy: z.string().optional(),
});

export type OrgWorkflowsRecord = z.infer<typeof OrgWorkflowsRecord>;

/** A GitHub organization linked to the Slack workspace that directs it. */
export const OrgLinkRecord = z.object({
  org: z.string(),
  team: z.string(),
  /** Who linked it, by GitHub login. */
  linkedBy: z.string(),
  linkedAt: z.string(),
});

export type OrgLinkRecord = z.infer<typeof OrgLinkRecord>;

export const OwnerRecord = z.object({
  owner: z.string(),
  /** Where every job runs that no size below names. */
  poolId: z.string(),
  /** A pool for each size of job, where the organization wants one. */
  sizes: z.partialRecord(TaskSize, z.string()).optional(),
  updatedAt: z.string(),
});

export type OwnerRecord = z.infer<typeof OwnerRecord>;

/** How local-model runs have done in one repository, and whether it still gets them. */
export const LocalRunsRecord = z.object({
  repository: z.string(),
  /** Oldest first, the last few. */
  recent: z.array(LocalOutcome),
  /** No local runs here since then, until reset or a local run succeeds. */
  stoppedAt: z.string().optional(),
  updatedAt: z.string(),
});

export type LocalRunsRecord = z.infer<typeof LocalRunsRecord>;
