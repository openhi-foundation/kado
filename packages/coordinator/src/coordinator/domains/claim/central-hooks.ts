import type { ClaimRequest } from "@kado/protocol";
import { LOCAL_AGENT } from "@kado/protocol";
import type { Capabilities, RunPick } from "../../../roles";
import { pickRun } from "../../../roles";
import type { ResolvedLoopAndHooks } from "../../../workflows/agent-loop-config";
import { candidateProfiles } from "./central-hooks-policy";
import type {
  CentralHooksPolicy,
  CentralHooksSelectionContext,
} from "./central-hooks-policy";

type WorkerProfile = ClaimRequest["profiles"][number];

const hasCentralHooksCap = (p: WorkerProfile): boolean =>
  p.capabilities.includes("centralHooks");

const requiresHooks = (loopAndHooks?: ResolvedLoopAndHooks): boolean =>
  Boolean(loopAndHooks?.agentLoop) ||
  Boolean(loopAndHooks?.hooks?.rules.length);

export const matchesAgentCentralHooks = (
  profiles: ClaimRequest["profiles"],
  effectiveAgent: string | undefined,
  allowAnyAgent: boolean,
): boolean => {
  if (!effectiveAgent) {
    return profiles.some(hasCentralHooksCap);
  }

  const matching = profiles.filter(
    (p) => p.id === effectiveAgent || p.agent === effectiveAgent,
  );

  return matching.length > 0
    ? matching.some(hasCentralHooksCap)
    : allowAnyAgent &&
        profiles.length > 0 &&
        profiles.every(hasCentralHooksCap);
};

const isAnyAgentAllowed = (opts: {
  readonly policy?: CentralHooksPolicy;
  readonly agentProfile?: string;
}): boolean =>
  Boolean(opts.policy?.anyAgent) &&
  !opts.agentProfile &&
  opts.policy?.pickedAgent !== LOCAL_AGENT;

const evaluatePolicyAgents = (opts: {
  readonly profiles: ClaimRequest["profiles"];
  readonly request: ClaimRequest;
  readonly policy?: CentralHooksPolicy;
  readonly agentProfile?: string;
}): boolean => {
  const picked = opts.policy?.pickedAgent;
  const local = opts.request.localModel?.agent;
  const effective = picked === LOCAL_AGENT ? (local ?? picked) : picked;

  return matchesAgentCentralHooks(
    opts.profiles,
    effective,
    isAnyAgentAllowed(opts),
  );
};

export const hasCentralHooksForAgent = (opts: {
  readonly profiles: ClaimRequest["profiles"];
  readonly request: ClaimRequest;
  readonly policy?: CentralHooksPolicy;
  readonly agentProfile?: string;
}): boolean => {
  if (!requiresHooks(opts.policy?.loopAndHooks)) {
    return true;
  }

  return opts.request.profiles.length === 0
    ? opts.request.capabilities.includes("centralHooks")
    : evaluatePolicyAgents(opts);
};

const narrowToCentralHooks = (
  able: Capabilities,
  request: ClaimRequest,
): Capabilities => {
  const hookAgents = new Set(
    request.profiles.flatMap((p) =>
      p.capabilities.includes("centralHooks") ? [p.agent, p.id] : [],
    ),
  );

  const localAgent = request.localModel?.agent;

  const keepAgent = (a: string): boolean =>
    a === LOCAL_AGENT
      ? Boolean(localAgent && hookAgents.has(localAgent))
      : hookAgents.has(a);

  return { ...able, anyAgent: false, agents: able.agents.filter(keepAgent) };
};

export const selectCentralHooksPick = (
  ctx: CentralHooksSelectionContext,
  initialPick: RunPick,
): RunPick | undefined => {
  if (ctx.asked.profiles.length === 0) {
    return initialPick;
  }

  const allowed = hasCentralHooksForAgent({
    profiles: candidateProfiles(ctx.candidate, ctx.asked),
    request: ctx.asked,
    policy: {
      loopAndHooks: ctx.loopAndHooks,
      pickedAgent: initialPick.agent,
      anyAgent: Boolean(ctx.able.anyAgent),
    },
    agentProfile: ctx.candidate.agentProfile,
  });

  if (allowed) {
    return initialPick;
  }

  return pickRun(
    ctx.role,
    ctx.candidate,
    ctx.models,
    narrowToCentralHooks(ctx.able, ctx.asked),
    {
      localAllowed: ctx.localAllowed,
      image: ctx.image,
    },
  );
};
