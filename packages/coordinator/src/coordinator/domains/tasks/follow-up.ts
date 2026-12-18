import { orgOf } from "../../../budget";
import { CoordinatorError } from "../../../errors";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  AddAssignmentInput,
  AssignmentRecord,
} from "../../../substrate/types/assignment";
import type {
  SourceRef,
  WorkspaceRepository,
} from "../../../substrate/types/common";
import { taskSize } from "../../../substrate/utils/source";
import { budgetReached } from "../budget/cap";
import { poolForRepository } from "../../../pools/drinking";
import { getRepository } from "../repositories/store";
import { relatedOf } from "./builders";
import { resolveRoleAndConfig } from "./create-context";
import { getAssignment, getTask } from "./queries";

const readSavedBranch = (input: AddAssignmentInput): string | undefined => {
  const branch: string | number | undefined =
    input.source.context?.defaultBranch;

  return typeof branch === "string" ? branch : undefined;
};

const hasBaseSwitchInputs = (
  base: string | undefined,
  saved: string | undefined,
  hasOntoRef: boolean,
): base is string => Boolean(base && saved && !hasOntoRef);

const shouldSwitchBase = (
  base: string | undefined,
  saved: string | undefined,
  input: AddAssignmentInput,
): base is string =>
  hasBaseSwitchInputs(base, saved, Boolean(input.source.context?.ontoRef)) &&
  saved !== base &&
  input.baseRef === saved;

const currentBase = async (
  ctx: CoordinatorContext,
  repository: string,
  input: AddAssignmentInput,
): Promise<{ baseRef: string; source: SourceRef }> => {
  const saved = readSavedBranch(input);
  const base = (await getRepository(ctx, repository))?.settings.base;

  if (!shouldSwitchBase(base, saved, input)) {
    return { baseRef: input.baseRef, source: input.source };
  }

  return {
    baseRef: base,
    source: {
      ...input.source,
      context: { ...input.source.context, defaultBranch: base },
    },
  };
};

const resolveNamedWorkspace = (
  input: AddAssignmentInput,
  first: AssignmentRecord,
  repository: string,
): ReadonlyArray<WorkspaceRepository> => {
  if (input.workspace) {
    return input.workspace;
  }

  return repository === first.repository ? (first.workspace ?? []) : [];
};

const resolveFollowUpWorkspace = async (
  ctx: CoordinatorContext,
  args: {
    readonly repository: string;
    readonly input: AddAssignmentInput;
    readonly first: AssignmentRecord;
  },
): Promise<Array<WorkspaceRepository>> => {
  const named = resolveNamedWorkspace(args.input, args.first, args.repository);
  const related = await relatedOf(ctx, args.repository);

  return [
    ...named,
    ...related.filter(
      (r) =>
        !named.some(
          (n) => n.repository.toLowerCase() === r.repository.toLowerCase(),
        ),
    ),
  ];
};

const loadTaskFirstAssignment = async (
  ctx: CoordinatorContext,
  taskId: string,
) => {
  const task = await getTask(ctx, taskId);

  const first = task
    ? await getAssignment(ctx, task.assignmentIds[0])
    : undefined;

  if (!task || !first) {
    throw new CoordinatorError(
      "not_found",
      task ? "task has no assignment" : "no such task",
    );
  }

  return first;
};

export const loadFollowUpContext = async (
  ctx: CoordinatorContext,
  taskId: string,
  input: AddAssignmentInput,
) => {
  const first = await loadTaskFirstAssignment(ctx, taskId);
  const repository = input.repository ?? first.repository;
  const { baseRef, source } = await currentBase(ctx, repository, input);

  const workspace = await resolveFollowUpWorkspace(ctx, {
    repository,
    input,
    first,
  });

  const requestedSize = first.size ?? taskSize(first.kind, first.tier);

  const { poolId, size } = await poolForRepository(
    ctx,
    repository,
    requestedSize,
  );

  const held = await budgetReached(ctx, orgOf(repository));

  const { role, config } = await resolveRoleAndConfig(ctx, {
    repository,
    input,
    first,
    size,
  });

  return {
    first,
    repository,
    baseRef,
    source,
    workspace,
    poolId,
    size,
    held,
    role,
    config,
  };
};
