import type { AssignmentSpec, ModelSize, OrgSpend } from "@kado/protocol";
import { LOCAL_AGENT } from "@kado/protocol";
import { orgOf } from "../../../budget";
import type { roleOfWork, RunPick } from "../../../roles";
import { localImageForRole } from "../../../roles";
import type { ResolvedLoopAndHooks } from "../../../workflows/agent-loop-config";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { RepositoryReader } from "../../../substrate/types/common";
import type { PoolRecord } from "../../../substrate/types/org";
import { buildGetsBrowser } from "../execution/leases";
import { runGuardInfo } from "../../../guard/egress";
import { approachForOrg } from "../orgs/config";
import { applyCandidateContext, applyClaimResumeAndMerge } from "./tx";

export interface BuildClaimSpecArgs {
  readonly candidate: AssignmentRecord;
  readonly role: ReturnType<typeof roleOfWork>;
  readonly picked: RunPick;
  readonly pool: PoolRecord | undefined;
  readonly member: string | undefined;
  readonly reached: OrgSpend | undefined;
  readonly tier: ModelSize | undefined;
  readonly model: string | undefined;
  readonly runModel: string | undefined;
  readonly loopAndHooks: ResolvedLoopAndHooks;
  readonly readRepository: RepositoryReader;
}

const applyRoleModel = (
  spec: NonNullable<AssignmentSpec["role"]>,
  picked: RunPick,
  runModel?: string,
): void => {
  if (picked.model) {
    spec.modelName = picked.model.name;
  }

  if (runModel && picked.agent !== LOCAL_AGENT) {
    spec.model = runModel;
  }
};

const buildRoleSpec = (
  args: BuildClaimSpecArgs,
): NonNullable<AssignmentSpec["role"]> => {
  const { role, picked, pool, member, candidate, runModel } = args;

  const spec: NonNullable<AssignmentSpec["role"]> = {
    name: role.name,
    displayName: role.displayName,
    agent: picked.agent,
  };

  applyRoleModel(spec, picked, runModel);

  const localImg = member
    ? localImageForRole(pool, role, candidate.roleImage)
    : undefined;

  if (localImg) {
    spec.image = localImg;
  }

  if (role.instructions) {
    spec.instructions = role.instructions;
  }

  return spec;
};

const resolveFallbackModel = (args: BuildClaimSpecArgs): string | undefined =>
  args.runModel && args.picked.agent !== LOCAL_AGENT && !args.reached
    ? args.runModel
    : undefined;

const applyCandidateModel = (
  spec: AssignmentSpec,
  args: BuildClaimSpecArgs,
): void => {
  if (args.tier) {
    spec.tier = args.tier;
  }

  const model = args.model ?? resolveFallbackModel(args);

  if (model) {
    spec.model = model;
  }
};

const fetchClaimSpecExtras = (
  deps: CoordinatorContext,
  candidate: AssignmentRecord,
  readRepository: RepositoryReader,
) => {
  const isCode = (candidate.kind ?? "code") === "code";

  return Promise.all([
    runGuardInfo(deps, candidate, readRepository),
    buildGetsBrowser(deps, candidate, readRepository),
    isCode
      ? approachForOrg(
          deps,
          orgOf(candidate.repository),
          candidate.instructions,
        )
      : Promise.resolve(undefined),
  ]);
};

const applyLoopAndHooks = (
  spec: AssignmentSpec,
  loopAndHooks: ResolvedLoopAndHooks,
): void => {
  if (loopAndHooks.agentLoop) {
    spec.agentLoop = loopAndHooks.agentLoop;
  }

  if (loopAndHooks.hooks) {
    spec.hooks = loopAndHooks.hooks;
  }
};

const applyClaimExtras = (
  spec: AssignmentSpec,
  args: {
    readonly candidate: AssignmentRecord;
    readonly loopAndHooks: ResolvedLoopAndHooks;
    readonly extras: Awaited<ReturnType<typeof fetchClaimSpecExtras>>;
  },
): void => {
  const [guard, browser, approach] = args.extras;

  if (guard) {
    spec.guard = guard;
  }

  if (browser) {
    spec.browser = browser;
  }

  if (approach) {
    spec.approach = approach;
  }

  applyLoopAndHooks(spec, args.loopAndHooks);
};

export const buildClaimSpec = async (
  deps: CoordinatorContext,
  args: BuildClaimSpecArgs,
): Promise<AssignmentSpec> => {
  const { candidate, loopAndHooks, readRepository } = args;
  const extras = await fetchClaimSpecExtras(deps, candidate, readRepository);

  const spec: AssignmentSpec = {
    assignmentId: candidate.assignmentId,
    taskId: candidate.taskId,
    title: candidate.title,
    instructions: candidate.instructions,
    repository: candidate.repository,
    baseRef: candidate.baseRef,
    requiredCapabilities: candidate.requiredCapabilities,
    agentProfile: candidate.agentProfile,
    kind: candidate.kind ?? "code",
    role: buildRoleSpec(args),
  };

  applyClaimExtras(spec, { candidate, loopAndHooks, extras });
  applyClaimResumeAndMerge(spec, candidate);
  applyCandidateContext(spec, candidate);
  applyCandidateModel(spec, args);

  return spec;
};
