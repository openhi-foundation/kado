import type { DeliveryRun, DeliveryServices } from "./run";
import { notesOf, recordNotes } from "../../memory";
import { unlessUnsupported } from "../../memory-provider";
import { authorOfLink, isKado } from "../members";

/**
 * The agent's `Note:` lines become proposals an operator accepts or
 * rejects. Keyed by attempt and line, so a redelivery proposes each once.
 */
export async function proposeNotes(
  {
    context,
    assignment,
    attempt,
  }: Pick<DeliveryRun, "context" | "assignment" | "attempt">,
  { memory, app }: Partial<Pick<DeliveryServices, "memory" | "app">>,
) {
  if (!attempt || !memory) {
    return;
  }

  const { notes } = notesOf(attempt.result?.summary ?? "");
  // An organization whose memory is read-only keeps no proposals.
  await unlessUnsupported(
    () =>
      recordNotes(
        memory,
        context.owner,
        context.repo,
        notes,
        `${assignment.assignmentId}/${attempt.attemptId}`,
        assignment.role?.name,
        app ? authorOfLink(app, context.owner) : undefined,
        app ? (login) => isKado(app, login) : undefined,
      ),
    undefined,
  );
}
