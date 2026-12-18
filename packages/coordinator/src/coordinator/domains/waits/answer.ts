import { PLAN_MARKER } from "@kado/protocol";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  AddAssignmentInput,
  AssignmentRecord,
} from "../../../substrate/types/assignment";
import type { TaskRecord, WaitingRecord } from "../../../substrate/types/task";
import { addAssignment } from "../tasks/assignments";
import { activeAssignment } from "../tasks/conversations";
import { getAssignment, getTask } from "../tasks/queries";
import {
  answerLiveWait,
  buildResumeInput,
  isLiveAnswerable,
  recordApproval,
  resolvePlanReply,
} from "./answer-live";
import type { WaitsResumeDeps } from "./resume";
import { settlePartialResume, settleResume } from "./resume";

const mapResumedWorkspace = (from: AssignmentRecord, waiting: WaitingRecord) =>
  from.workspace?.map((w) => {
    const kept = waiting.workspace?.find((k) => k.repository === w.repository);

    return kept ? { ...w, baseRef: kept.fromSha, diffBase: kept.diffBase } : w;
  });

const buildResumedSource = (
  from: AssignmentRecord,
  waiting: WaitingRecord,
  by?: string,
) => {
  const base = { ...from.source, deliveryId: `answer:${waiting.assignmentId}` };

  return by
    ? { ...base, context: { ...from.source.context, answeredBy: by } }
    : base;
};

const optionalResumedFields = (
  from: AssignmentRecord,
  waiting: WaitingRecord,
) => {
  const workspace = mapResumedWorkspace(from, waiting);

  return {
    ...(workspace ? { workspace } : undefined),
    ...(from.attachments?.length
      ? { attachments: from.attachments }
      : undefined),
  };
};

const buildResumedAssignment = (
  from: AssignmentRecord,
  waiting: WaitingRecord,
  reply: {
    readonly approving: boolean;
    readonly told: string;
    readonly by?: string;
  },
): AddAssignmentInput => ({
  source: buildResumedSource(from, waiting, reply.by),
  title: from.title,
  instructions: reply.approving
    ? from.instructions.replace(PLAN_MARKER, "## Plan approved")
    : from.instructions,
  baseRef: waiting.fromSha ?? from.baseRef,
  repository: from.repository,
  agentProfile: waiting.agent ?? from.agentProfile,
  resume: buildResumeInput(waiting, reply.told),
  ...optionalResumedFields(from, waiting),
});

interface AnswerArgs {
  readonly taskId: string;
  readonly text: string;
  readonly by?: string;
}

const answerResumedWait = async (
  deps: WaitsResumeDeps,
  args: AnswerArgs & {
    readonly waiting: WaitingRecord;
    readonly from: AssignmentRecord;
  },
): Promise<"resumed" | undefined> => {
  const { approving, told } = resolvePlanReply(args.from, args.text);

  const resumed = await addAssignment(
    deps,
    args.taskId,
    buildResumedAssignment(args.from, args.waiting, {
      approving,
      told,
      by: args.by,
    }),
  );

  if (approving && !resumed.duplicate) {
    await recordApproval(deps, args.from, args.by);
  }

  await settleResume(deps, {
    taskId: args.taskId,
    waiting: args.waiting,
    from: args.from,
    resumedId: resumed.assignmentId,
  });

  return resumed.duplicate ? undefined : "resumed";
};

const resolveWaitingTarget = async (
  ctx: CoordinatorContext,
  task: TaskRecord,
  active: AssignmentRecord | undefined,
) => {
  if (!task.waiting || active) {
    return undefined;
  }

  const from = await getAssignment(ctx, task.waiting.assignmentId);

  return from ? { waiting: task.waiting, from } : undefined;
};

const dispatchWaitAnswer = async (
  deps: WaitsResumeDeps,
  args: AnswerArgs,
  task: TaskRecord,
): Promise<"live" | "resumed" | undefined> => {
  const active = await activeAssignment(deps, task);

  if (isLiveAnswerable(active)) {
    return answerLiveWait(deps, { active, text: args.text, by: args.by });
  }

  const target = await resolveWaitingTarget(deps, task, active);

  return target
    ? answerResumedWait(deps, {
        ...args,
        waiting: target.waiting,
        from: target.from,
      })
    : undefined;
};

export const answer = async (
  deps: WaitsResumeDeps,
  args: AnswerArgs,
): Promise<"live" | "resumed" | undefined> => {
  await auditStore(deps, {
    store: "tasks",
    action: "write",
    operation: "answer",
    owner: "*",
    subject: args.taskId,
  });

  await settlePartialResume(deps, args.taskId);

  const task = await getTask(deps, args.taskId);

  return task ? dispatchWaitAnswer(deps, args, task) : undefined;
};
