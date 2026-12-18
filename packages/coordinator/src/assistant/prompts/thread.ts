import type { AssistantContext } from "../assistant";
import type { Coordinator } from "../../coordinator";
import { conversationOf } from "../assistant";
import { qaConversation } from "../../substrate/utils/source";
import type { TaskRecord } from "../../substrate/types/task";
import type { AssignmentRecord } from "../../substrate/types/assignment";

const lastAssignment = async (coordinator: Coordinator, task: TaskRecord) => {
  const id = task.assignmentIds.at(-1);

  return id === undefined ? undefined : coordinator.getAssignment(id);
};

const taskTitle = (task: TaskRecord) =>
  `"${task.title}"${task.source.link ? ` (${task.source.link})` : ""}`;

const assignmentState = (
  last: AssignmentRecord | undefined,
  fallback: string,
) => `${last?.state ?? fallback}${last?.reason ? ` (${last.reason})` : ""}`;

const taskPulls = (task: TaskRecord) =>
  `${task.pullRequestUrl ? ` Its PR: ${task.pullRequestUrl}.` : ""}${task.workspacePullRequests?.length ? ` Its PRs in other repositories: ${task.workspacePullRequests.join(", ")}.` : ""}`;

const taskQuestion = (task: TaskRecord, last: AssignmentRecord | undefined) => {
  return (
    task.waiting?.question ??
    (last?.state === "waiting_for_input" ? last.question : undefined)
  );
};

/**
 * What a conversation about Kado's work starts from: the task, where its
 * run stands, its PR and any question it waits on.
 */
const taskLines = async (
  coordinator: Coordinator,
  taskId: string,
): Promise<Array<string>> => {
  const task = await coordinator.getTask(taskId);

  if (!task) {
    return [];
  }

  const last = await lastAssignment(coordinator, task);

  const question = taskQuestion(task, last);

  return [
    "",
    `This thread is about your work ${taskTitle(task)}. Its last run is ${assignmentState(last, "unknown")}.${taskPulls(task)}${question ? ` It is waiting for an answer to: "${question}".` : ""}`,
    "Replies here are usually about that work: answer its question with answer_question, give its PR changes with send_feedback, stop it with cancel_work, and check it with work_status.",
  ];
};

/**
 * The newest QA run started in this thread, when it isn't what the thread
 * is about already, so a later turn here knows of it.
 */
const qaLines = async (
  coordinator: Coordinator,
  conversation: string,
  taskId: string | undefined,
): Promise<Array<string>> => {
  let task;
  let last;

  try {
    task = await coordinator.taskForConversation(qaConversation(conversation));

    if (!task || task.taskId === taskId) {
      return [];
    }

    last = await lastAssignment(coordinator, task);
  } catch {
    // Nothing to add when it can't be read.
    return [];
  }

  return [
    "",
    `A QA run was started in this thread: ${taskTitle(task)}, ${assignmentState(last, "state unknown")}. Its report is posted here when it finishes; work_status shows where it stands.`,
  ];
};

const isSlackThread = (context: AssistantContext) =>
  (context.surface ?? "slack") === "slack" &&
  context.threadTs &&
  context.threadTs !== "dm";

export const threadLines = async (
  coordinator: Coordinator,
  context: AssistantContext,
) => [
  ...(context.taskId ? await taskLines(coordinator, context.taskId) : []),
  ...(isSlackThread(context)
    ? await qaLines(coordinator, conversationOf(context), context.taskId)
    : []),
];
