import {
  BUILT_IN_ROLES,
  builtInRole,
  DEFAULT_LOCAL_HEAD_START_MS,
  effectiveConfig,
  JR_ENGINEER,
  LOCAL_AGENT,
  MODEL_SIZES,
  modelsFor,
  OrgConfig,
  OrgWorkflows,
  parseRoleFile,
  QA_ROLE,
  reachesSize,
  REVIEWER_ROLE,
  RoleFileError,
  roleLabel,
  sizeNeeded,
  SR_ENGINEER,
  type AgentProfile,
  type AssignmentKind,
  type ClaimRequest,
  type ContainerStatus,
  type LocalModelStatus,
  ModelSize,
  type OrgModel,
  type PoolSettings,
  type RoleDefinition,
  type TaskSize,
  sizeRank,
} from "@kado/protocol";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { POOL_IMAGE } from "./pools/images";
import { gflReader } from "./workflows/gfl";

export { POOL_IMAGE, poolImageError } from "./pools/images";

/** A worker counts as online for the head start if it asked for work this recently. */
export const LOCAL_ONLINE_MS = 2 * 60_000;

/**
 * How long an organization's roles are kept in memory before they're read
 * from the table again. Setting them here forgets them at once; other
 * coordinator instances see the change within this long.
 */
export const ROLES_TTL_MS = 30_000;

/* ------------------------------------------------------------------------ */
/* An organization's roles                                                  */
/* ------------------------------------------------------------------------ */

/** One role an organization set, as its markdown. */
export interface RoleText {
  readonly name: string;
  readonly text: string;
}

/** What an organization set: its roles, and its models' YAML when it set them. */
export interface OrgFiles {
  readonly roles: ReadonlyArray<RoleText>;
  readonly config?: string;
}

/** Reads what an organization set; empty when it set nothing. */
export type RoleSource = (owner: string) => Promise<OrgFiles>;

/** How the organization's models are named in what's wrong with them. */
export const MODELS_LABEL = "models";

/** Only the GFL text fields that need conversion before OrgWorkflows parses. */
const GflVersion = z.looseObject({
  gfl: z.string().optional(),
  version: z.union([z.string(), z.number()]).optional(),
});
const GflEnvelope = z.looseObject({
  workflows: z
    .array(z.looseObject({ versions: z.array(GflVersion).optional() }))
    .optional(),
});

/** An organization's roles: built-ins with its own over them. */
export interface OrgRoles {
  readonly roles: ReadonlyArray<RoleDefinition>;
  /** Its models and settings, the built-ins filling in what it leaves out. */
  readonly config: OrgConfig;
  /**
   * Settings that no longer pass the checks, and why; their built-in (if
   * any) stays. Kado checks each when it's set, so this is only for ones
   * set before a check changed.
   */
  readonly errors: ReadonlyArray<{
    readonly path: string;
    readonly error: string;
  }>;
  /** Set when the settings couldn't be read at all; built-ins only. */
  readonly unreadable?: string;
}

/**
 * An organization's models YAML read and checked, or why it was refused.
 * Kado's built-ins stand in for a refused one.
 */
export const parseOrgConfig = (
  text: string,
): { config: OrgConfig } | { error: string } => {
  let raw: unknown;
  try {
    raw = parseYaml(text) ?? {};
  } catch (error) {
    return {
      error: `not valid YAML: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`,
    };
  }
  const parsed = OrgConfig.safeParse(raw);
  if (!parsed.success) {
    return {
      error: parsed.error.issues
        .map((i) => `${i.path.join(".") || MODELS_LABEL}: ${i.message}`)
        .join("; "),
    };
  }
  return { config: parsed.data };
};

/** An organization's workflow registry read and checked, or why it was refused. */
export const parseOrgWorkflows = (
  text: string,
): { config: OrgWorkflows } | { error: string } => {
  let raw: unknown;
  try {
    raw = parseYaml(text) ?? {};
  } catch (error) {
    return {
      error: `not valid YAML: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`,
    };
  }
  // A version given as GFL text is read into the stored object first.
  const read = gflReader();
  const envelope = GflEnvelope.safeParse(raw);
  const source = envelope.success ? envelope.data : raw;
  const versions = envelope.success
    ? (envelope.data.workflows ?? []).flatMap((w) => w.versions ?? [])
    : [];

  for (const v of versions) {
    if (v.gfl === undefined) continue;

    const version = v.version;

    if (!read) {
      return {
        error: `version "${String(version)}" is GFL text, which this build can't read; give the workflow as an object`,
      };
    }
    try {
      v.workflow = read(v.gfl);
      delete v.gfl;
    } catch (error) {
      return {
        error: `version "${String(version)}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const parsed = OrgWorkflows.safeParse(source);
  if (!parsed.success) {
    return {
      error: parsed.error.issues
        .map((i) => `${i.path.join(".") || "workflows"}: ${i.message}`)
        .join("; "),
    };
  }
  return { config: parsed.data };
};

/** Why a role's markdown was refused, without the role's name in front. */
export const roleError = (error: unknown): string =>
  error instanceof RoleFileError
    ? error.message.slice(error.path.length + 2)
    : String(error);

/** Built-ins, each replaced by a valid role of the same name, then the org's own. */
export const mergeRoles = (
  input: OrgFiles,
  /** The roles every organization starts with: Kado's, plus a product's own. */
  base: ReadonlyArray<RoleDefinition> = BUILT_IN_ROLES,
): OrgRoles => {
  const { roles: texts, config: configText } = input;
  const errors: Array<{ path: string; error: string }> = [];
  let config: OrgConfig | undefined;
  if (configText !== undefined) {
    const read = parseOrgConfig(configText);
    if ("error" in read) {
      errors.push({ path: MODELS_LABEL, error: read.error });
    } else {
      config = read.config;
    }
  }
  const own: Array<RoleDefinition> = [];
  for (const role of texts) {
    try {
      own.push(parseRoleFile(role.name, role.text));
    } catch (error) {
      errors.push({ path: roleLabel(role.name), error: roleError(error) });
    }
  }
  const named = new Map(own.map((r) => [r.name, r]));
  return {
    roles: [
      ...base.map((r) => named.get(r.name) ?? r),
      ...own.filter((r) => !base.some((b) => b.name === r.name)),
    ],
    config: effectiveConfig(config),
    errors,
  };
};

/**
 * Each organization's roles, read from what it set in Kado (the
 * coordinator's table) and kept briefly in memory. When they can't be
 * read, the built-ins stand in.
 */
export class RoleCatalog {
  private readonly cache = new Map<
    string,
    { readonly at: number; readonly roles: Promise<OrgRoles> }
  >();

  public constructor(
    private readonly source: RoleSource,
    private readonly ttlMs = ROLES_TTL_MS,
    private readonly now: () => number = Date.now,
    private readonly base: ReadonlyArray<RoleDefinition> = BUILT_IN_ROLES,
  ) {}

  public async rolesOf(owner: string): Promise<OrgRoles> {
    const name = owner.toLowerCase();
    const cached = this.cache.get(name);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.roles;
    const roles = this.source(owner).then(
      (files) => mergeRoles(files, this.base),
      (error: unknown) => {
        if (this.cache.get(name)?.roles === roles) {
          this.cache.delete(name);
        }

        return {
          ...mergeRoles({ roles: [] }, this.base),
          unreadable: error instanceof Error ? error.message : String(error),
        };
      },
    );
    this.cache.set(name, { at: this.now(), roles });
    return roles;
  }

  /** A role by name: the organization's, else built in; undefined when neither has it. */
  public async role(
    owner: string,
    name: string,
  ): Promise<RoleDefinition | undefined> {
    return (await this.rolesOf(owner)).roles.find((r) => r.name === name);
  }

  /** Read the organization's roles again next time, such as after one is set. */
  public forget(owner: string): void {
    this.cache.delete(owner.toLowerCase());
  }

  /** Read every organization's roles again, such as after a migration. */
  public clear(): void {
    this.cache.clear();
  }
}

/* ------------------------------------------------------------------------ */
/* The role a piece of work is in                                           */
/* ------------------------------------------------------------------------ */

/** The built-in role a piece of work is in when nobody picked one. */
export const defaultRoleName = (work: {
  readonly kind?: AssignmentKind;
  readonly tier?: ModelSize;
  readonly size?: TaskSize;
}): string => {
  const kind = work.kind ?? "code";
  if (kind === "qa") return QA_ROLE;
  if (kind === "review") return REVIEWER_ROLE;
  if (kind !== "code") return SR_ENGINEER;
  // A tier says how big it is; runs added to a task (fixes, follow-ups)
  // carry the task's size instead.
  const small = work.tier
    ? sizeRank(work.tier) <= sizeRank("small")
    : work.size === "small";
  return small ? JR_ENGINEER : SR_ENGINEER;
};

/** The role a piece of work is in, and what was decided for it when it was asked for. */
export interface WorkRole {
  readonly kind?: AssignmentKind;
  readonly tier?: ModelSize;
  readonly size?: TaskSize;
  readonly role?: RoleDefinition;
  /** The organization's models it may run on, in the order to try them. */
  readonly models?: ReadonlyArray<OrgModel>;
  /** The organization's image for its role, from its settings or the role. */
  readonly roleImage?: string;
  /** The organization's free-first head start, when it sets one. */
  readonly freeHeadStartMs?: number;
  readonly seniorOnly?: boolean;
}

/**
 * The role a piece of work runs in: the one recorded on it, or the
 * built-in its kind and size call for (older records have none). A role
 * that needs no machine never reaches a worker, so its work runs in the
 * default role instead.
 */
export const roleOfWork = (work: WorkRole): RoleDefinition => {
  if (work.seniorOnly && work.role?.name !== SR_ENGINEER) {
    return builtInRole(SR_ENGINEER)!;
  }
  if (work.role?.machine) return work.role;
  return builtInRole(defaultRoleName(work))!;
};

/** The models a piece of work may run on: as recorded, else the built-ins for its role and size. */
export const modelsOfWork = (work: WorkRole): ReadonlyArray<OrgModel> => {
  const role = roleOfWork(work);
  if (work.models?.length && work.role?.name === role.name) return work.models;
  return modelsFor(role, sizeNeeded(role, work.tier), effectiveConfig());
};

/**
 * Whether a run in this role, on this agent, is a Jr Engineer's: the
 * Reviewer gates its PR and a Sr Engineer takes over when it fails.
 */
export const isJuniorRun = (
  role: string | undefined,
  agent: string | undefined,
): boolean => role === JR_ENGINEER || agent === LOCAL_AGENT;

/* ------------------------------------------------------------------------ */
/* What a worker can run                                                    */
/* ------------------------------------------------------------------------ */

/** What deciding whether a worker can take work needs to know about it. */
export interface RoleWorker {
  readonly kind?: "laptop" | "cloud";
  readonly poolId?: string;
  readonly memberOf?: string;
  /** For a pool member: the sizes an operator gave it, and whether it may run locally. */
  readonly levels?: ReadonlyArray<ModelSize>;
  readonly local?: boolean;
  readonly paused?: boolean;
  /** Null when the worker last said it has none. */
  readonly localModel?: LocalModelStatus | null;
  readonly container?: ContainerStatus | null;
  readonly polledAt?: string;
  readonly revokedAt?: string;
}

/** A worker as matching sees it right now. */
export interface Capabilities {
  /** One of Kado's own containers, which alone get staging logins. */
  readonly cloud: boolean;
  readonly member: boolean;
  readonly sizes: ReadonlyArray<ModelSize>;
  /** Its agents, plus `local` when it may run on its own model now. */
  readonly agents: ReadonlyArray<string>;
  /** The model its local server has, when `local` is among its agents. */
  readonly localModel?: string;
  /** Models it narrowed itself to, by name or id. */
  readonly offers?: ReadonlyArray<string>;
  /**
   * It named no agent Kado's models use (an older or scripted worker, such
   * as a canary's): it runs any paid model and any tooling, as before
   * roles. Never a pool member.
   */
  readonly anyAgent?: boolean;
  readonly tooling: ReadonlyArray<string>;
  /** A container's role image; undefined for the default. */
  readonly image?: string;
}

/** Agents Kado's models run on; a worker naming none of them is an older or scripted one. */
export const KNOWN_AGENTS = ["claude", "codex", "opencode"] as const;

/** A member's sizes: what an operator gave it, small unless set. */
const memberSizes = (levels: ReadonlyArray<string> | undefined) => {
  const sizes = (levels ?? []).flatMap((level) => {
    const parsed = ModelSize.safeParse(level);
    return parsed.success ? [parsed.data] : [];
  });
  return sizes.length ? sizes : (["small"] as Array<ModelSize>);
};

/**
 * A worker's capabilities from what it said in its claim: agents from
 * its profiles, `local` when it's a pool member allowed to run locally and
 * its model answered, tooling it named (a QA-capable agent drives a
 * browser). Sizes: a member's are an operator's to set (small unless set),
 * and a member with no container runtime runs nothing; a container's are
 * its pool's, up to its largest tier; anyone else's are all of them, as
 * before roles.
 */
export const capabilitiesOf = (
  worker: RoleWorker,
  request: Pick<
    ClaimRequest,
    | "profiles"
    | "localModel"
    | "tooling"
    | "image"
    | "capabilities"
    | "offers"
    | "container"
  >,
  pool?: Pick<PoolSettings, "maxTier">,
): Capabilities => {
  const cloud = Boolean(worker.poolId);
  const member = !cloud && Boolean(worker.memberOf);
  const profiles: ReadonlyArray<AgentProfile> = request.profiles ?? [];
  const local =
    member && worker.local !== false && Boolean(request.localModel?.available);
  const sizes: ReadonlyArray<ModelSize> = member
    ? request.container?.available
      ? memberSizes(worker.levels)
      : []
    : cloud && pool?.maxTier
      ? MODEL_SIZES.filter(
          (s) => MODEL_SIZES.indexOf(s) <= MODEL_SIZES.indexOf(pool.maxTier!),
        )
      : MODEL_SIZES;
  const browser = profiles.some((p) => p.capabilities.includes("qa"));
  const anyAgent =
    !member && !profiles.some((p) => KNOWN_AGENTS.some((a) => a === p.agent));
  return {
    cloud,
    member,
    sizes,
    ...(anyAgent ? { anyAgent: true } : {}),
    agents: [
      ...new Set([
        ...profiles.map((p) => p.agent),
        ...(local ? [LOCAL_AGENT] : []),
      ]),
    ],
    ...(local && request.localModel?.model
      ? { localModel: request.localModel.model }
      : {}),
    ...(request.offers ? { offers: request.offers } : {}),
    tooling: [
      ...new Set([...(request.tooling ?? []), ...(browser ? ["browser"] : [])]),
    ],
    ...(cloud && request.image ? { image: request.image } : {}),
  };
};

/**
 * The image a pool's containers run a role's work in: the pool's map for
 * it, else the organization's own (its settings, else the role) when
 * the pool allows that and it's in a kado-pool-* repository, else
 * undefined for the pool's default image.
 */
export const imageForRole = (
  pool: Pick<PoolSettings, "roleImages" | "orgImages" | "image"> | undefined,
  role: Pick<RoleDefinition, "name" | "image">,
  orgImage?: string,
): string | undefined => {
  const own = orgImage ?? role.image;
  const poolOwn = pool?.roleImages?.[role.name];
  const image =
    (poolOwn !== undefined && POOL_IMAGE.test(poolOwn) ? poolOwn : undefined) ??
    (pool?.orgImages && own && POOL_IMAGE.test(own) ? own : undefined);
  return image && image !== pool?.image ? image : undefined;
};

/**
 * The image a self-hosted worker runs a role's task in: the pool's map,
 * else the organization's own, else undefined for the worker's default
 * (Kado's worker image).
 */
export const localImageForRole = (
  pool: Pick<PoolSettings, "roleImages"> | undefined,
  role: Pick<RoleDefinition, "name" | "image">,
  orgImage?: string,
): string | undefined =>
  pool?.roleImages?.[role.name] ?? orgImage ?? role.image;

/** What a piece of work asks of the worker that takes it. */
export interface RoleWork {
  readonly kind?: AssignmentKind;
  readonly tier?: ModelSize;
  /** An agent asked for by name ("with codex"), over the role's. */
  readonly agentProfile?: string;
}

/** How a worker would run a piece of work: the agent, and the organization's model. */
export interface RunPick {
  readonly agent: string;
  readonly model?: OrgModel;
}

/**
 * How a worker would run this role's work, or undefined when it can't
 * take it: never QA on a pool member (staging logins never leave Kado's
 * containers); the size needed within the worker's; the tooling, which for a
 * container means the role's image; then the first of the work's models
 * the worker has (`local` only where allowed, and the model its server
 * has when one is named). A named agent goes over the models.
 */
export const pickRun = (
  role: RoleDefinition,
  work: RoleWork,
  models: ReadonlyArray<OrgModel>,
  worker: Capabilities,
  options: {
    /** Local work is still trusted in this repository. */
    readonly localAllowed?: boolean;
    /** The image the pool runs this role in, for containers. */
    readonly image?: string;
  } = {},
): RunPick | undefined => {
  if (!role.machine) return undefined;
  // QA never goes to a pool member; staging logins go only to Kado's own
  // containers (checked when a run asks for them), as before roles.
  if ((work.kind === "qa" || role.name === QA_ROLE) && worker.member) {
    return undefined;
  }
  if (!reachesSize(worker.sizes, sizeNeeded(role, work.tier))) {
    return undefined;
  }
  if (worker.cloud) {
    // A container runs one image: the role's, or the default.
    if ((worker.image ?? undefined) !== (options.image ?? undefined)) {
      return undefined;
    }
    if (
      !options.image &&
      !worker.anyAgent &&
      !role.needs.every((n) => worker.tooling.includes(n))
    ) {
      return undefined;
    }
  } else if (
    !worker.member &&
    !worker.anyAgent &&
    !role.needs.every((n) => worker.tooling.includes(n))
  ) {
    // A member runs the role's image, which brings its tooling.
    return undefined;
  }
  // Asked for by name: the claim already checked this worker has it.
  if (work.agentProfile) return { agent: work.agentProfile };
  const model = models.find((m) => runs(worker, m, options.localAllowed));
  return model ? { agent: model.agent, model } : undefined;
};

/** Whether a worker can run one of the organization's models now. */
export const runs = (
  worker: Pick<Capabilities, "agents" | "localModel" | "offers" | "anyAgent">,
  model: OrgModel,
  localAllowed = true,
): boolean => {
  if (worker.anyAgent && model.agent !== LOCAL_AGENT) return true;
  if (!worker.agents.includes(model.agent)) return false;
  if (model.agent === LOCAL_AGENT) {
    if (!localAllowed) return false;
    if (model.model && model.model !== worker.localModel) return false;
    return true;
  }
  return (
    !worker.offers ||
    worker.offers.includes(model.name) ||
    (model.model !== undefined && worker.offers.includes(model.model))
  );
};

/** Whether a free model is among a piece of work's choices, for its head start. */
export const prefersFree = (
  role: Pick<RoleDefinition, "prefer">,
  models: ReadonlyArray<OrgModel>,
): boolean => role.prefer === "free" && models.some((m) => m.cost === "free");

/**
 * Whether a pool member would take free local work now: online, not
 * paused, allowed to run locally, with its local model and a container
 * runtime, at the size needed.
 */
export const localAvailable = (
  worker: RoleWorker,
  poolId: string,
  now: number,
  needed: ModelSize = "small",
): boolean =>
  worker.memberOf === poolId &&
  !worker.poolId &&
  !worker.revokedAt &&
  !worker.paused &&
  worker.local !== false &&
  Boolean(worker.localModel?.available) &&
  worker.container?.available !== false &&
  reachesSize(memberSizes(worker.levels), needed) &&
  Boolean(worker.polledAt) &&
  now - Date.parse(worker.polledAt!) <= LOCAL_ONLINE_MS;

/** How long free-first work waits: the organization's setting, else the pool's, else two minutes. */
export const headStartOf = (
  pool: Pick<PoolSettings, "localHeadStartMs">,
  work?: Pick<WorkRole, "freeHeadStartMs">,
): number =>
  work?.freeHeadStartMs ?? pool.localHeadStartMs ?? DEFAULT_LOCAL_HEAD_START_MS;
