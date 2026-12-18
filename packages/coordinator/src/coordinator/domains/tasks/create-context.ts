import type { OrgSpend } from "@kado/protocol";
import { SR_ENGINEER, tierOfSize } from "@kado/protocol";
import { orgOf } from "../../../budget";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  AddAssignmentInput,
  AssignmentRecord,
} from "../../../substrate/types/assignment";
import type { WorkspaceRepository } from "../../../substrate/types/common";
import type {
  CreateTaskInput,
  CreateTaskResult,
} from "../../../substrate/types/task";
import { taskSize } from "../../../substrate/utils/source";
import { budgetReached } from "../budget/cap";
import { configFor } from "../orgs/config";
import { roleFor, roleOfNew } from "../orgs/roles";
import { poolForRepository } from "../../../pools/drinking";
import { lookupDuplicateDelivery, relatedOf } from "./builders";
import { taskForConversation } from "./conversations";

const resolveCreateWorkspace = (
  ctx: CoordinatorContext,
  input: CreateTaskInput,
): Promise<Array<WorkspaceRepository>> =>
  input.workspace
    ? Promise.resolve([...input.workspace])
    : (input.kind ?? "code") === "code"
      ? relatedOf(ctx, input.repository)
      : Promise.resolve([]);

const requestedCreateSize = (input: CreateTaskInput) =>
  taskSize(
    input.kind,
    input.tier ??
      (input.role?.machine ? tierOfSize(input.role.size) : undefined),
  );

const resolveRoleConfig = (
  ctx: CoordinatorContext,
  args: {
    readonly repository: string;
    readonly role: Awaited<ReturnType<typeof roleOfNew>>;
    readonly tier: AssignmentRecord["tier"];
    readonly taskId: string;
  },
) =>
  args.role
    ? configFor(ctx, {
        owner: orgOf(args.repository),
        role: args.role,
        tier: args.tier,
        taskId: args.taskId,
      })
    : Promise.resolve(undefined);

export const resolveCreateContext = async (
  ctx: CoordinatorContext,
  input: CreateTaskInput,
  taskId: string,
) => {
  const { poolId, size } = await poolForRepository(
    ctx,
    input.repository,
    requestedCreateSize(input),
  );

  const workspace = await resolveCreateWorkspace(ctx, input);

  const held: OrgSpend | undefined =
    input.kind === "converse"
      ? undefined
      : await budgetReached(ctx, orgOf(input.repository));

  const role = await roleOfNew(ctx, input.repository, input);

  const config = await resolveRoleConfig(ctx, {
    repository: input.repository,
    role,
    tier: input.tier,
    taskId,
  });

  return { poolId, size, workspace, held, role, config };
};

const CREATE_CONVERSATION_TX_OFFSET = 4;

const resolveLostConversation = async (
  ctx: CoordinatorContext,
  expect: CreateTaskInput["expectConversation"],
  cancelled: ReadonlyArray<number>,
): Promise<CreateTaskResult | undefined> => {
  if (!expect || !cancelled.some((i) => i >= CREATE_CONVERSATION_TX_OFFSET)) {
    return undefined;
  }

  const first = await taskForConversation(ctx, expect.name);

  return first
    ? {
        taskId: first.taskId,
        assignmentId: first.assignmentIds[0] ?? "",
        duplicate: true,
      }
    : undefined;
};

export const resolveDuplicateCreate = async (
  ctx: CoordinatorContext,
  input: CreateTaskInput,
  cancelled: ReadonlyArray<number>,
): Promise<CreateTaskResult | undefined> => {
  if (cancelled.includes(0)) {
    return {
      ...(await lookupDuplicateDelivery(ctx, input.source)),
      duplicate: true,
    };
  }

  return resolveLostConversation(ctx, input.expectConversation, cancelled);
};

const resolveDefaultRole = (
  ctx: CoordinatorContext,
  args: {
    readonly repository: string;
    readonly first: AssignmentRecord;
    readonly size: ReturnType<typeof taskSize>;
  },
) => {
  const isCode = (args.first.kind ?? "code") === "code";

  return isCode && args.first.role?.machine
    ? Promise.resolve(args.first.role)
    : roleOfNew(ctx, args.repository, { size: args.size });
};

interface FollowUpRoleArgs {
  readonly repository: string;
  readonly input: AddAssignmentInput;
  readonly first: AssignmentRecord;
  readonly size: ReturnType<typeof taskSize>;
}

const resolveFollowUpRole = (
  ctx: CoordinatorContext,
  args: FollowUpRoleArgs,
) => {
  if (args.input.seniorOnly) {
    return roleFor(ctx, orgOf(args.repository), SR_ENGINEER);
  }

  return args.input.role?.machine
    ? args.input.role
    : resolveDefaultRole(ctx, args);
};

export const resolveRoleAndConfig = async (
  ctx: CoordinatorContext,
  args: FollowUpRoleArgs,
) => {
  const role = await resolveFollowUpRole(ctx, args);

  const config = await resolveRoleConfig(ctx, {
    repository: args.repository,
    role,
    tier: args.first.tier,
    taskId: args.first.taskId,
  });

  return { role, config };
};
