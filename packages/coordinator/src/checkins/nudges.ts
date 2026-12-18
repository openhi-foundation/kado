import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../errors";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { readCheckinItem } from "../substrate/types/readers";
import type { CheckinItemRecord } from "../substrate/types/slack";
import { occCondition, occVersionOf, retryOcc } from "../substrate/utils/occ";

const readCheckinItemState = async (ctx: CoordinatorContext, item: string) => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.checkinItem(item),
      ConsistentRead: true,
    }),
  );

  return {
    existed: Boolean(Item),
    record: Item
      ? readCheckinItem(Item)
      : { item: item.toLowerCase(), actions: [] },
    version: occVersionOf(Item),
  };
};

export const getCheckinItem = async (
  ctx: CoordinatorContext,
  item: string,
): Promise<CheckinItemRecord> => (await readCheckinItemState(ctx, item)).record;

const buildCheckinActionItem = (
  input: {
    readonly item: string;
    readonly action: string;
    readonly at: string;
    readonly entry: CheckinItemRecord["actions"][number];
  },
  state: Awaited<ReturnType<typeof readCheckinItemState>>,
) => {
  const lastNudgeAt =
    input.action === "nudge" ? input.at : state.record.lastNudgeAt;

  const base = {
    ...key.checkinItem(input.item),
    type: "checkin_item",
    item: input.item.toLowerCase(),
    actions: [input.entry, ...state.record.actions].slice(0, 10),
    version: (state.version ?? 0) + 1,
  };

  return lastNudgeAt ? { ...base, lastNudgeAt } : base;
};

export const noteCheckinAction = async (
  ctx: CoordinatorContext,
  input: {
    readonly item: string;
    readonly action: string;
    readonly detail?: string;
  },
): Promise<void> => {
  const at = ctx.now().toISOString();

  const entry: CheckinItemRecord["actions"][number] = input.detail
    ? { action: input.action, at, detail: input.detail.slice(0, 300) }
    : { action: input.action, at };

  await retryOcc(`check-in item ${input.item}`, async () => {
    const state = await readCheckinItemState(ctx, input.item);
    const existing = state.existed ? { version: state.version } : undefined;

    await ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: buildCheckinActionItem(
          { item: input.item, action: input.action, at, entry },
          state,
        ),
        ...occCondition(existing, true),
      }),
    );

    return true;
  });
};

export const hasCheckinDm = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  login: string,
): Promise<boolean> =>
  Boolean(
    (
      await ctx.client.send(
        new GetCommand({
          TableName: ctx.tableName,
          Key: key.checkinDm(assignmentId, login),
          ConsistentRead: true,
        }),
      )
    ).Item,
  );

export const takeCheckinDm = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  login: string,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: { ...key.checkinDm(assignmentId, login), type: "checkin_dm" },
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );

    return true;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return false;
    }

    throw error;
  }
};

export const takeCheckinNudge = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  max: number,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.checkinRun(assignmentId),
        UpdateExpression: "ADD nudges :one SET #type = :type",
        ConditionExpression: "attribute_not_exists(nudges) OR nudges < :max",
        ExpressionAttributeNames: { "#type": "type" },
        ExpressionAttributeValues: {
          ":one": 1,
          ":max": max,
          ":type": "checkin_run",
        },
      }),
    );

    return true;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return false;
    }

    throw error;
  }
};
