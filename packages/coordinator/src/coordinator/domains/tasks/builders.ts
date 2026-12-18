import type { AssignmentKind, OrgSpend } from "@kado/protocol";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { BUDGET_HOLD, holdLine } from "../../../budget";
import { INDEX, key, queueFor } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { outboxPut } from "../../../substrate/middleware/store";
import type {
  SourceRef,
  WorkspaceRepository,
} from "../../../substrate/types/common";
import type { CreateTaskInput } from "../../../substrate/types/task";
import { conversationsOf } from "../../../substrate/utils/source";
import { holdsIssue } from "../budget/holds";
import { getRepository } from "../repositories/store";

export const queuePlace = (args: {
  readonly poolId: string | undefined;
  readonly assignmentId: string;
  readonly now: string;
  readonly held: OrgSpend | undefined;
}) =>
  args.held
    ? {
        gsi1pk: INDEX.held,
        gsi1sk: `${args.held.org}#${args.now}#${args.assignmentId}`,
        heldAt: args.now,
      }
    : {
        gsi1pk: queueFor(args.poolId),
        gsi1sk: `${args.now}#${args.assignmentId}`,
      };

export const holdNotice = (args: {
  readonly source: SourceRef;
  readonly kind: AssignmentKind | undefined;
  readonly held: OrgSpend | undefined;
}) =>
  args.held && holdsIssue(args.source, args.kind, args.held.org)
    ? { reason: BUDGET_HOLD, detail: { hold: holdLine(args.held) } }
    : undefined;

export const buildQueuedOutbox = (
  ctx: CoordinatorContext,
  args: {
    readonly taskId: string;
    readonly assignmentId: string;
    readonly source: SourceRef;
    readonly kind: AssignmentKind | undefined;
    readonly held: OrgSpend | undefined;
    readonly now: string;
  },
) =>
  outboxPut(ctx, {
    taskId: args.taskId,
    assignmentId: args.assignmentId,
    state: "queued",
    source: args.source,
    now: args.now,
    ...holdNotice({
      source: args.source,
      kind: args.kind,
      held: args.held,
    }),
  });

export const relatedOf = async (
  ctx: CoordinatorContext,
  repository: string,
): Promise<Array<WorkspaceRepository>> => {
  const related =
    (await getRepository(ctx, repository))?.settings.related ?? [];

  const lower = repository.toLowerCase();
  const others = related.filter((r) => r.repository.toLowerCase() !== lower);

  return Promise.all(
    others.map(async (r) => ({
      repository: r.repository,
      baseRef:
        (await getRepository(ctx, r.repository))?.settings.base ?? "HEAD",
      note: r.note,
    })),
  );
};

export const lookupDuplicateDelivery = async (
  ctx: CoordinatorContext,
  source: SourceRef,
): Promise<{ readonly taskId: string; readonly assignmentId: string }> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.delivery(source.kind, source.deliveryId),
    }),
  );

  return {
    taskId: String(Item?.taskId ?? ""),
    assignmentId: String(Item?.assignmentId ?? ""),
  };
};

const buildExpectCondition = (
  expect: CreateTaskInput["expectConversation"],
  conversation: string,
) => {
  if (expect?.name !== conversation) {
    return undefined;
  }

  return expect.taskId
    ? {
        ConditionExpression: "taskId = :expected",
        ExpressionAttributeValues: { ":expected": expect.taskId },
      }
    : { ConditionExpression: "attribute_not_exists(pk)" };
};

export const buildConversationPuts = (
  ctx: CoordinatorContext,
  args: {
    readonly input: CreateTaskInput;
    readonly taskId: string;
    readonly now: string;
  },
) =>
  conversationsOf(args.input.source).map((conversation) => {
    const base = {
      TableName: ctx.tableName,
      Item: {
        ...key.conversation(conversation),
        type: "conversation",
        taskId: args.taskId,
        updatedAt: args.now,
      },
    };

    const cond = buildExpectCondition(
      args.input.expectConversation,
      conversation,
    );

    return { Put: cond ? { ...base, ...cond } : base };
  });

export const buildTaskRecord = (args: {
  readonly input: CreateTaskInput;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly now: string;
}) => {
  const base = {
    ...key.task(args.taskId),
    type: "task",
    taskId: args.taskId,
    title: args.input.title,
    source: args.input.source,
    assignmentIds: [args.assignmentId],
    createdAt: args.now,
  };

  return args.input.workflow
    ? { ...base, workflow: args.input.workflow }
    : base;
};
