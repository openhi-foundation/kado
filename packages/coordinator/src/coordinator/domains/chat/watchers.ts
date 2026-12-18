import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { key, TABLE_KEYS } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll } from "../../../substrate/middleware/store";
import { ttlEpoch } from "../../../substrate/utils/dynamo";

export const watchIssue = async (
  ctx: CoordinatorContext,
  issueNodeId: string,
  thread: { team: string; channel: string; threadTs: string },
): Promise<void> => {
  const id = `${thread.team}:${thread.channel}:${thread.threadTs}`;

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.issueWatcher(issueNodeId, id),
        type: "issue_watcher",
        ...thread,
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 14),
      },
    }),
  );
};

export const issueWatchers = async (
  ctx: CoordinatorContext,
  issueNodeId: string,
): Promise<Array<{ team: string; channel: string; threadTs: string }>> => {
  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": `WATCH#${issueNodeId}` },
    ConsistentRead: true,
  });

  return items.map((i) => ({
    team: String(i.team),
    channel: String(i.channel),
    threadTs: String(i.threadTs),
  }));
};
