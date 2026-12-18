import type { SlackChannelSettings } from "@kado/protocol";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { CoordinatorError } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { readSlackChannel } from "../../../substrate/types/readers";
import type { SlackChannelRecord } from "../../../substrate/types/slack";
import { deleteExisting } from "../../../substrate/utils/conditional";
import { getItem } from "../../../substrate/utils/dynamo";
import { getSlackWorkspace } from "./workspaces";

export const putSlackChannel = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly channel: string;
    readonly settings: SlackChannelSettings;
  },
): Promise<SlackChannelRecord> => {
  const workspace = await getSlackWorkspace(ctx, input.team);

  if (!workspace) {
    throw new CoordinatorError("not_found", `${input.team} is not served`);
  }

  const owner = orgOf(input.settings.repository);

  if (!workspace.owners.includes(owner)) {
    throw new CoordinatorError(
      "bad_request",
      `${input.team} may not direct work at ${owner}`,
    );
  }

  const record: SlackChannelRecord = {
    team: input.team,
    channel: input.channel,
    ...input.settings,
    updatedAt: ctx.now().toISOString(),
  };

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.slackChannel(input.team, input.channel),
        type: "slack_channel",
        ...record,
      },
    }),
  );

  return record;
};

export const getSlackChannel = async (
  ctx: CoordinatorContext,
  team: string,
  channel: string,
): Promise<SlackChannelRecord | undefined> => {
  const Item = await getItem(ctx, key.slackChannel(team, channel));

  return Item ? readSlackChannel(Item) : undefined;
};

export const removeSlackChannel = async (
  ctx: CoordinatorContext,
  team: string,
  channel: string,
): Promise<void> => {
  if (!(await deleteExisting(ctx, key.slackChannel(team, channel)))) {
    throw new CoordinatorError("not_found", `${channel} has no default`);
  }
};
