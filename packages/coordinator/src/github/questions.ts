import { questionOf } from "@kado/protocol";
import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
} from "../coordinator";
import { notesOf } from "../memory";
import { guardStopOf, isDecoyStop } from "./guardstop";
import type { GitHubPublisher, PublishContext } from "./publisher";

/** The most issues and PRs one task waits on. */
export const MAX_WAITS = 10;

const REF =
  /(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+))|(?:(?:([\w.-]+)\/([\w.-]+))?#(\d+))/g;

/**
 * The issues and PRs a run ended waiting on, from its `Waiting on:` lines,
 * as `owner/repo#N`. A bare `#N` is in the task's own repository.
 */
export const waitRefsOf = (text: string, repository: string): Array<string> => {
  const refs: Array<string> = [];
  for (const line of notesOf(text).waitingOn) {
    for (const m of line.matchAll(REF)) {
      const ref = (
        m[3]
          ? `${m[1]}/${m[2]}#${m[3]}`
          : `${m[4] ? `${m[4]}/${m[5]}` : repository}#${m[6]}`
      ).toLowerCase();
      if (!refs.includes(ref)) refs.push(ref);
    }
  }
  return refs.slice(0, MAX_WAITS);
};

/** Refs as people read them: "a, b and c". */
export const listed = (refs: ReadonlyArray<string>) =>
  refs.length < 2
    ? refs.join("")
    : `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}`;

/**
 * Whether an attempt stopped to ask and nobody answered in time, or the
 * guard refused one of its actions: either way its work is kept and a
 * reply carries it on.
 */
export const askedAndWaiting = (attempt: AttemptRecord | undefined) =>
  attempt?.result?.kind === "needs_input" ||
  attempt?.result?.kind === "needs_permission";

/** Whether an attempt stopped because the guard refused something. */
export const stoppedByGuard = (attempt: AttemptRecord | undefined) =>
  attempt?.result?.kind === "needs_permission";

/**
 * Keep a run that stopped to ask: its work goes to a branch of its own
 * (`kado/wip/<task>`, never a PR), and the task notes what it's waiting
 * on so an answer can continue it. Safe to repeat.
 */
export const saveForAnswer = async (
  coordinator: Coordinator,
  publisher: GitHubPublisher,
  context: PublishContext,
  assignment: AssignmentRecord,
  attempt: AttemptRecord,
  /** Issues and PRs it waits on instead of a person's answer. */
  on?: ReadonlyArray<string>,
  /** What it waits for when the run asked no question of its own. */
  asked?: string,
): Promise<string> => {
  const question = on?.length
    ? `I'm waiting on ${listed(on)} to land.`
    : (questionOf(attempt.result?.summary ?? "") ?? asked ?? "a question");
  // A decoy stop keeps nothing a reply could resume.
  const stop = guardStopOf(attempt);
  if (stop && isDecoyStop(stop)) return question;
  const task = await coordinator.getTask(assignment.taskId);
  if (task?.waiting?.assignmentId === assignment.assignmentId) return question;
  const saved = attempt.changesRef
    ? await publisher.pushWork(
        context,
        attempt,
        `kado/wip/${assignment.taskId}`,
      )
    : undefined;
  // The workspace's other repositories' work, on the same branch in each.
  const workspace = [];
  for (const changes of attempt.workspaceChanges ?? []) {
    // One repository that can't be saved doesn't stop the question: its
    // work is left out, and the rest carry on from theirs.
    try {
      const there = await publisher.contextFor(changes.repository, context);
      if (!there) continue;
      const kept = await publisher.pushWork(
        there,
        attempt,
        `kado/wip/${assignment.taskId}`,
        changes.changesRef,
      );
      workspace.push({
        repository: changes.repository,
        fromSha: kept.sha,
        diffBase: kept.baseSha,
      });
    } catch (error) {
      console.log(
        JSON.stringify({
          msg: "kado.workspace_save_failed",
          repository: changes.repository,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  await coordinator.setTaskWaiting(assignment.taskId, {
    assignmentId: assignment.assignmentId,
    question,
    ...(saved ? { fromSha: saved.sha, diffBase: saved.baseSha } : {}),
    ...(workspace.length ? { workspace } : {}),
    agent: attempt.provenance?.agent,
    ...(attempt.provenance && assignment.sessionRef
      ? { sessionId: await sessionIdOf(coordinator, assignment) }
      : {}),
    hasSession: Boolean(assignment.sessionRef),
    ...(on?.length ? { on: [...on] } : {}),
  });
  return question;
};

const sessionIdOf = async (
  coordinator: Coordinator,
  assignment: AssignmentRecord,
): Promise<string | undefined> =>
  (await coordinator.sessionOf(assignment))?.sessionId;
