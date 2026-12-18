import {
  MAX_HOOK_RULES,
  MAX_PHASE_CHECKS,
  MAX_PHASE_INSTRUCTIONS,
  MAX_PHASE_SKILLS,
  MAX_SKILL_CATALOG,
  defaultOodaLoop,
  tightenAgainstOrgBaseline,
  tightenPermissions,
} from "@kado/protocol";
import type {
  AgentLoopSpec,
  AssignmentKind,
  HookPolicySpec,
  LoopPhase,
  OrgSettings,
  PhaseOverride,
  RepositorySettings,
  SkillCatalogEntry,
} from "@kado/protocol";

export interface LoopAndHooksInput {
  readonly orgSettings?: Pick<
    OrgSettings,
    "defaultAgentLoop" | "defaultHookWorkflows" | "enableOodaDefault"
  >;
  readonly repoSettings?: Pick<
    RepositorySettings,
    "agentLoop" | "hookWorkflows" | "skills" | "phaseOverrides"
  >;
  readonly kind?: AssignmentKind;
}

export interface ResolvedLoopAndHooks {
  readonly agentLoop?: AgentLoopSpec;
  readonly hooks?: HookPolicySpec;
}

const assertBound = (label: string, actual: number, max: number): void => {
  if (actual > max) {
    throw new Error(`${label} (${actual}) exceeds maximum of ${max}`);
  }
};

const lookupOverride = (
  overrides: Readonly<Record<string, PhaseOverride>>,
  phase: LoopPhase,
): PhaseOverride | undefined => {
  if (Object.hasOwn(overrides, phase.phase)) {
    return overrides[phase.phase];
  }

  return Object.hasOwn(overrides, phase.id) ? overrides[phase.id] : undefined;
};

const mergePhaseOverride = (
  phase: LoopPhase,
  override: PhaseOverride,
): LoopPhase => {
  const permissions = override.permissions
    ? tightenPermissions(phase.permissions, override.permissions)
    : phase.permissions;
  const existing = new Set(phase.skills.map((s) => s.name));
  const addedSkills = (override.addSkills ?? [])
    .filter((name) => !existing.has(name))
    .map((name) => ({ name, inject: "on-match" as const }));
  const instructions = override.instructions
    ? phase.instructions
      ? `${phase.instructions}\n\n${override.instructions}`
      : override.instructions
    : phase.instructions;
  const checks = [...phase.checks, ...(override.addChecks ?? [])];
  const skills = [...phase.skills, ...addedSkills];

  if (instructions) {
    assertBound(
      `phase "${phase.phase}" instructions length`,
      instructions.length,
      MAX_PHASE_INSTRUCTIONS,
    );
  }
  assertBound(`phase "${phase.phase}" checks`, checks.length, MAX_PHASE_CHECKS);
  assertBound(`phase "${phase.phase}" skills`, skills.length, MAX_PHASE_SKILLS);

  return {
    ...phase,
    permissions,
    checks,
    skills,
    ...(instructions ? { instructions } : {}),
    ...(override.modelSize ? { modelSize: override.modelSize } : {}),
  };
};

const composeHookPolicy = (
  orgWorkflows: ReadonlyArray<HookPolicySpec> | undefined,
  repoWorkflows: ReadonlyArray<HookPolicySpec> | undefined,
  repoSkills: ReadonlyArray<SkillCatalogEntry> | undefined,
  agentLoop: AgentLoopSpec | undefined,
): HookPolicySpec | undefined => {
  const rules = [...(orgWorkflows ?? []), ...(repoWorkflows ?? [])].flatMap(
    (w) => w.rules,
  );
  assertBound("merged hook rules", rules.length, MAX_HOOK_RULES);

  // Insert org skills first so repo configs can never overwrite or evict them.
  const skillsByName = new Map<string, SkillCatalogEntry>();
  for (const s of (orgWorkflows ?? []).flatMap((w) => w.skills)) {
    skillsByName.set(s.name, s);
  }
  const orgSkillNames = new Set(skillsByName.keys());
  const repoPool = [
    ...(repoSkills ?? []),
    ...(repoWorkflows ?? []).flatMap((w) => w.skills),
  ];
  for (const s of repoPool) {
    if (!orgSkillNames.has(s.name)) {
      skillsByName.set(s.name, s);
    }
  }
  assertBound(
    "merged hook skill catalog",
    skillsByName.size,
    MAX_SKILL_CATALOG,
  );

  const referenced = new Set(
    agentLoop?.phases.flatMap((p) => p.skills.map((s) => s.name)) ?? [],
  );
  const anyReferenced = [...skillsByName.keys()].some((name) =>
    referenced.has(name),
  );
  if (rules.length === 0 && !anyReferenced) {
    return undefined;
  }

  return {
    name: "effective-hooks",
    version: "1",
    rules,
    skills: [...skillsByName.values()],
  };
};

const resolveLoop = (
  input: LoopAndHooksInput,
  noCheckout: boolean,
): AgentLoopSpec | undefined => {
  if (noCheckout) {
    return undefined;
  }
  const { orgSettings, repoSettings, kind = "code" } = input;
  const orgBaseline =
    orgSettings?.defaultAgentLoop ??
    (kind === "code" && orgSettings?.enableOodaDefault
      ? defaultOodaLoop()
      : undefined);
  const baseLoop = repoSettings?.agentLoop
    ? orgBaseline
      ? tightenAgainstOrgBaseline(repoSettings.agentLoop, orgBaseline)
      : repoSettings.agentLoop
    : orgBaseline;
  const overrides = repoSettings?.phaseOverrides;
  if (!baseLoop || !overrides || Object.keys(overrides).length === 0) {
    return baseLoop;
  }

  return {
    ...baseLoop,
    phases: baseLoop.phases.map((p) => {
      const ov = lookupOverride(overrides, p);
      return ov ? mergePhaseOverride(p, ov) : p;
    }),
  };
};

/**
 * Resolves the effective GFL agent loop and central hook policy for a claimed
 * assignment using `Repo -> Org -> defaultOodaLoop()` inheritance.
 */
export const resolveAssignmentLoopAndHooks = (
  input: LoopAndHooksInput,
): ResolvedLoopAndHooks => {
  const { orgSettings, repoSettings, kind = "code" } = input;
  const noCheckout = kind === "converse" || kind === "compact";
  const agentLoop = resolveLoop(input, noCheckout);
  const hookRefNames =
    agentLoop?.hookWorkflows ??
    (noCheckout ? repoSettings?.agentLoop?.hookWorkflows : undefined);
  const allowedNames = hookRefNames?.length ? new Set(hookRefNames) : undefined;
  const scopedRepoWorkflows = allowedNames
    ? repoSettings?.hookWorkflows?.filter((w) => allowedNames.has(w.name))
    : repoSettings?.hookWorkflows;
  const hooks = composeHookPolicy(
    orgSettings?.defaultHookWorkflows,
    scopedRepoWorkflows,
    repoSettings?.skills,
    agentLoop,
  );

  const result: { agentLoop?: AgentLoopSpec; hooks?: HookPolicySpec } = {};
  if (agentLoop) {
    result.agentLoop = agentLoop;
  }
  if (hooks) {
    result.hooks = hooks;
  }
  return result;
};
