import type { ClaimRequest } from "@kado/protocol";
import type { Capabilities, modelsOfWork, roleOfWork } from "../../../roles";
import type { ResolvedLoopAndHooks } from "../../../workflows/agent-loop-config";
import { resolveAssignmentLoopAndHooks } from "../../../workflows/agent-loop-config";
import type { AssignmentRecord } from "../../../substrate/types/assignment";

export interface CentralHooksPolicy {
  readonly loopAndHooks?: ResolvedLoopAndHooks;
  readonly pickedAgent?: string;
  readonly anyAgent?: boolean;
}

export interface CentralHooksSelectionContext {
  readonly role: ReturnType<typeof roleOfWork>;
  readonly candidate: AssignmentRecord;
  readonly models: ReturnType<typeof modelsOfWork>;
  readonly able: Capabilities;
  readonly asked: ClaimRequest;
  readonly localAllowed: boolean;
  readonly image: string | undefined;
  readonly loopAndHooks: ResolvedLoopAndHooks;
}

export const candidateProfiles = (
  candidate: AssignmentRecord,
  request: ClaimRequest,
): ClaimRequest["profiles"] =>
  candidate.agentProfile
    ? request.profiles.filter(
        (p) =>
          p.id === candidate.agentProfile || p.agent === candidate.agentProfile,
      )
    : request.profiles;

export const resolveLoopAndHooksSafely = (
  assignmentId: string,
  repository: string,
  input: Parameters<typeof resolveAssignmentLoopAndHooks>[0],
): ResolvedLoopAndHooks | undefined => {
  try {
    return resolveAssignmentLoopAndHooks(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    process.stderr.write(
      `${JSON.stringify({ msg: "kado.claim_skip_invalid_loop_or_hooks", assignmentId, repository, error: message })}\n`,
    );

    return undefined;
  }
};
