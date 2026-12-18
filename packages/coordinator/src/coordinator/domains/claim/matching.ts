import type { ClaimRequest } from "@kado/protocol";
import { conversationSlotsOf } from "@kado/protocol";
import { orgOf } from "../../../budget";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { leasedCount } from "../../../pools/counts";
import { getPool } from "../../../pools/pools";
import { hasCentralHooksForAgent } from "./central-hooks";
import type { CentralHooksPolicy } from "./central-hooks-policy";
import { candidateProfiles } from "./central-hooks-policy";

export const roomForOther = async (
  ctx: CoordinatorContext,
  poolId: string | undefined,
): Promise<boolean> => {
  if (!poolId) {
    return true;
  }

  const pool = await getPool(ctx, poolId);

  if (!pool) {
    return true;
  }

  const kept = conversationSlotsOf(pool);

  return kept === 0
    ? true
    : (await leasedCount(ctx, poolId, "other")) < pool.slots - kept;
};

export const profileMatches = (
  candidate: AssignmentRecord,
  request: ClaimRequest,
  policy?: CentralHooksPolicy,
): boolean => {
  const profiles = candidateProfiles(candidate, request);

  if (candidate.agentProfile && profiles.length === 0) {
    return false;
  }

  const available = new Set([
    ...request.capabilities,
    ...profiles.flatMap((p) => p.capabilities),
  ]);

  const hooksOk = hasCentralHooksForAgent({
    profiles,
    request,
    policy,
    agentProfile: candidate.agentProfile,
  });

  return (
    hooksOk && candidate.requiredCapabilities.every((c) => available.has(c))
  );
};

const matchesConverseTarget = (
  candidate: AssignmentRecord,
  request: ClaimRequest,
): boolean => {
  if (request.anyRepository) {
    return true;
  }

  const owner = orgOf(candidate.repository);

  return (request.conversationsFor ?? []).some((o) => sameIgnoreCase(o, owner));
};

const matchesRepositoryTarget = (
  candidate: AssignmentRecord,
  request: ClaimRequest,
): boolean =>
  candidate.kind === "converse"
    ? matchesConverseTarget(candidate, request)
    : request.anyRepository ||
      request.repositories.includes(candidate.repository);

const isCompactDisallowed = (
  candidate: AssignmentRecord,
  request: ClaimRequest,
  member: boolean,
): boolean =>
  candidate.kind === "compact" && (!request.anyRepository || member);

export const matchesClaim = (args: {
  readonly candidate: AssignmentRecord;
  readonly request: ClaimRequest;
  readonly member?: boolean;
  readonly policy?: CentralHooksPolicy;
}): boolean => {
  const { candidate, request, member = false, policy } = args;

  if (isCompactDisallowed(candidate, request, member)) {
    return false;
  }

  return (
    matchesRepositoryTarget(candidate, request) &&
    profileMatches(candidate, request, policy)
  );
};
