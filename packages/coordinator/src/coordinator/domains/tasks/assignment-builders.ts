import type { OrgSpend } from "@kado/protocol";
import { key } from "../../../table";
import type {
  AddAssignmentInput,
  AssignmentRecord,
} from "../../../substrate/types/assignment";
import type {
  SourceRef,
  WorkspaceRepository,
} from "../../../substrate/types/common";
import type { CreateTaskInput } from "../../../substrate/types/task";
import type { taskSize } from "../../../substrate/utils/source";
import type { configFor } from "../orgs/config";
import type { roleOfNew } from "../orgs/roles";
import { queuePlace } from "./builders";

const applyRoleAndConfig = <T extends Record<string, unknown>>(
  base: T,
  role?: Awaited<ReturnType<typeof roleOfNew>>,
  config?: Awaited<ReturnType<typeof configFor>>,
) => {
  const withRole = role ? { ...base, role } : base;

  return config ? { ...withRole, ...config } : withRole;
};

const buildBaseAssignmentFields = (args: {
  readonly assignmentId: string;
  readonly taskId: string;
  readonly title: string;
  readonly instructions: string;
  readonly repository: string;
  readonly baseRef: string;
  readonly requiredCapabilities: ReadonlyArray<string>;
  readonly agentProfile?: string;
  readonly poolId: string | undefined;
  readonly size: ReturnType<typeof taskSize>;
  readonly source: SourceRef;
  readonly now: string;
  readonly held: OrgSpend | undefined;
  readonly role?: Awaited<ReturnType<typeof roleOfNew>>;
  readonly config?: Awaited<ReturnType<typeof configFor>>;
}) => {
  const { assignmentId, taskId, poolId, now, held } = args;

  const base = {
    ...key.assignment(assignmentId),
    type: "assignment",
    assignmentId,
    taskId,
    title: args.title,
    instructions: args.instructions,
    repository: args.repository,
    baseRef: args.baseRef,
    requiredCapabilities: [...args.requiredCapabilities],
    agentProfile: args.agentProfile,
    poolId,
    size: args.size,
    state: "queued",
    generation: 0,
    source: args.source,
    createdAt: now,
    updatedAt: now,
    ...queuePlace({ poolId, assignmentId, now, held }),
  };

  return applyRoleAndConfig(base, args.role, args.config);
};

const optionalQaPlan = (qaPlan: CreateTaskInput["qaPlan"]) =>
  qaPlan && (qaPlan.steps.length || qaPlan.notes) ? { qaPlan } : undefined;

const optionalKind = (kind: CreateTaskInput["kind"]) =>
  kind && kind !== "code" ? { kind } : undefined;

const optionalNonEmpty = <T>(keyName: string, list?: ReadonlyArray<T>) =>
  list?.length ? { [keyName]: [...list] } : undefined;

export const buildCreateAssignmentItem = (args: {
  readonly input: CreateTaskInput;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly now: string;
  readonly poolId: string | undefined;
  readonly size: ReturnType<typeof taskSize>;
  readonly workspace: ReadonlyArray<WorkspaceRepository>;
  readonly held: OrgSpend | undefined;
  readonly role?: Awaited<ReturnType<typeof roleOfNew>>;
  readonly config?: Awaited<ReturnType<typeof configFor>>;
}) => ({
  ...buildBaseAssignmentFields({
    assignmentId: args.assignmentId,
    taskId: args.taskId,
    title: args.input.title,
    instructions: args.input.instructions,
    repository: args.input.repository,
    baseRef: args.input.baseRef ?? "HEAD",
    requiredCapabilities: args.input.requiredCapabilities ?? [],
    agentProfile: args.input.agentProfile,
    poolId: args.poolId,
    size: args.size,
    source: args.input.source,
    now: args.now,
    held: args.held,
    role: args.role,
    config: args.config,
  }),
  ...optionalNonEmpty("workspace", args.workspace),
  ...(args.input.tier ? { tier: args.input.tier } : undefined),
  ...(args.input.model ? { model: args.input.model } : undefined),
  ...optionalKind(args.input.kind),
  ...optionalNonEmpty("attachments", args.input.attachments),
  ...optionalQaPlan(args.input.qaPlan),
  ...optionalNonEmpty("memorySources", args.input.memorySources),
});

export const buildFollowUpItem = (args: {
  readonly taskId: string;
  readonly assignmentId: string;
  readonly input: AddAssignmentInput;
  readonly first: AssignmentRecord;
  readonly repository: string;
  readonly baseRef: string;
  readonly source: SourceRef;
  readonly workspace: ReadonlyArray<WorkspaceRepository>;
  readonly poolId: string | undefined;
  readonly size: ReturnType<typeof taskSize>;
  readonly now: string;
  readonly held: OrgSpend | undefined;
  readonly role?: Awaited<ReturnType<typeof roleOfNew>>;
  readonly config?: Awaited<ReturnType<typeof configFor>>;
}) => ({
  ...buildBaseAssignmentFields({
    assignmentId: args.assignmentId,
    taskId: args.taskId,
    title: args.input.title,
    instructions: args.input.instructions,
    repository: args.repository,
    baseRef: args.baseRef,
    requiredCapabilities: args.first.requiredCapabilities,
    agentProfile: args.input.agentProfile ?? args.first.agentProfile,
    poolId: args.poolId,
    size: args.size,
    source: args.source,
    now: args.now,
    held: args.held,
    role: args.role,
    config: args.config,
  }),
  ...optionalNonEmpty("workspace", args.workspace),
  ...(args.input.resume ? { resume: args.input.resume } : undefined),
  ...optionalNonEmpty("attachments", args.input.attachments),
  ...(args.input.seniorOnly ? { seniorOnly: true } : undefined),
  ...(args.input.takeover ? { takeover: args.input.takeover } : undefined),
});
