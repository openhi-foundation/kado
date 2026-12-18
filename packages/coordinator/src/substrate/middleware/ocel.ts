import type { EventLog, OcelEventInput, OcelRef } from "../../ocel";
import { personRef } from "../../ocel";
import type { AssignmentRecord } from "../types/assignment";
import type { OutboxRecord, TaskRecord } from "../types/task";
import { errorMessage, orgOf } from "../utils/strings";
import type { CoordinatorContext } from "./context";
import { readAssignmentRaw, readTaskRaw } from "./store";

export type TaskLookup = (taskId: string) => Promise<TaskRecord | undefined>;

const RUN_EVENT_TYPES: Readonly<Record<string, OcelEventInput["type"]>> = {
  running: "run_started",
  waiting_for_input: "question_asked",
  succeeded: "run_finished",
  failed: "run_finished",
  canceled: "run_finished",
};

const writeOcelFailure = (fields: Record<string, string>) => {
  process.stderr.write(
    `${JSON.stringify({ msg: "kado.ocel_record_failed", ...fields })}\n`,
  );
};

/**
 * Record an event in the organization's log. Never throws: the log is a
 * record of what happened, and a failure to keep it mustn't undo that.
 */
export const logEvent = async (
  events: EventLog,
  owner: string,
  build: () => Promise<OcelEventInput>,
): Promise<void> => {
  try {
    await events.record(owner, await build());
  } catch (error) {
    writeOcelFailure({
      owner,
      error: errorMessage(error),
    });
  }
};

const cardAttributes = (
  context: NonNullable<TaskRecord["source"]["context"]> | undefined,
): Record<string, string | number> => {
  const attributes: Record<string, string | number> = {};

  if (context?.repository) {
    attributes.repository = String(context.repository);
  }

  if (context?.issueNumber) {
    attributes.issue = Number(context.issueNumber);
  }

  return attributes;
};

/** A task's card as an object: its issue's node id, else the task id. */
export const cardRef = async (
  getTask: TaskLookup,
  taskId: string,
): Promise<OcelRef> => {
  const context = (await getTask(taskId))?.source.context;

  return {
    type: "Task",
    id: String(context?.issueNodeId ?? taskId),
    qualifier: "card",
    attributes: cardAttributes(context),
  };
};

/** Who asked for a task's work, when it's known. */
export const requesterRefs = async (
  getTask: TaskLookup,
  taskId: string,
): Promise<Array<OcelRef>> => {
  const by = (await getTask(taskId))?.source.context?.requestedBy;

  return by ? [personRef(String(by), "requester")] : [];
};

const taskReaderFor = (ctx: CoordinatorContext): TaskLookup =>
  ctx.readTask ?? ((taskId) => readTaskRaw(ctx, taskId));

export const logApproval = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  by: string | undefined,
): Promise<void> => {
  const readTask = taskReaderFor(ctx);

  await logEvent(ctx.events, orgOf(assignment.repository), async () => ({
    id: `approval_given:${assignment.assignmentId}`,
    type: "approval_given",
    time: ctx.now().toISOString(),
    objects: [
      await cardRef(readTask, assignment.taskId),
      runRef(assignment.assignmentId),
      ...(by ? [personRef(by, "approver")] : []),
    ],
  }));
};

const recordRunEventUnsafe = async (
  ctx: CoordinatorContext,
  record: OutboxRecord,
): Promise<void> => {
  const type = RUN_EVENT_TYPES[record.state];

  if (!type) {
    return;
  }

  const assignment = await (
    ctx.readAssignment ?? ((id) => readAssignmentRaw(ctx, id))
  )(record.assignmentId);

  if (!assignment) {
    return;
  }

  const readTask = taskReaderFor(ctx);

  await logEvent(ctx.events, orgOf(assignment.repository), async () => ({
    id: `${type}:${record.outboxId}`,
    type,
    time: record.createdAt,
    attributes: { state: record.state },
    objects: [
      await cardRef(readTask, record.taskId),
      runRef(record.assignmentId),
      ...(type === "run_started"
        ? await requesterRefs(readTask, record.taskId)
        : []),
    ],
  }));
};

/**
 * A run's change of state, as the events it is: started, asked a question,
 * finished. Other changes aren't events a process has. Safe to repeat.
 */
export const recordRunEvent = async (
  ctx: CoordinatorContext,
  record: OutboxRecord,
): Promise<void> => {
  try {
    await recordRunEventUnsafe(ctx, record);
  } catch (error) {
    writeOcelFailure({
      outboxId: record.outboxId,
      error: errorMessage(error),
    });
  }
};

export const pullRef = (repository: string, number: number): OcelRef => ({
  type: "DocumentReference",
  id: `${repository.toLowerCase()}#${number}`,
  qualifier: "pull_request",
  attributes: { repository, number },
});

export const runRef = (assignmentId: string): OcelRef => ({
  type: "Provenance",
  id: assignmentId,
  qualifier: "run",
});
