import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import {
  INDEX,
  itemsOfType,
  key,
  openPullIndex,
  TABLE_KEYS,
} from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { queryAll } from "../../../substrate/middleware/store";
import type { PullRequestRecord } from "../../../substrate/types/github";
import {
  readPullRequests,
  tryReadPullRequest,
} from "../../../substrate/types/readers";

const needsOpenIndex = (item: StoredTableItem) => {
  const pr = tryReadPullRequest(item);

  return pr && pr.done !== true && item.gsi1pk !== INDEX.openPulls
    ? pr
    : undefined;
};

const backfillPullItem = async (
  ctx: CoordinatorContext,
  item: StoredTableItem,
): Promise<boolean> => {
  const pr = needsOpenIndex(item);

  if (!pr) {
    return false;
  }

  const index = openPullIndex(pr.repository, pr.number);

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.pullRequest(pr.repository, pr.number),
        UpdateExpression: "SET gsi1pk = :pk, gsi1sk = :sk",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(done) OR done <> :t) AND (attribute_not_exists(gsi1pk) OR gsi1pk <> :pk)",
        ExpressionAttributeValues: {
          ":pk": index.gsi1pk,
          ":sk": index.gsi1sk,
          ":t": true,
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

export const backfillOpenPullIndex = async (
  ctx: CoordinatorContext,
): Promise<number> => {
  const items = await itemsOfType(ctx.client, ctx.tableName, "pull_request");

  const results = await Promise.all(
    items.map((item) => backfillPullItem(ctx, item)),
  );

  return results.filter(Boolean).length;
};

const ensureOpenPullIndex = async (ctx: CoordinatorContext): Promise<void> => {
  const marker = key.scoped("SYSTEM", "PROPEN_BACKFILLED");

  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: marker }),
  );

  if (Item) {
    return;
  }

  await backfillOpenPullIndex(ctx);
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: { ...marker, doneAt: ctx.now().toISOString() },
    }),
  );
};

export const listPullRequests = async (
  ctx: CoordinatorContext,
): Promise<Array<PullRequestRecord>> => {
  const cache = ctx.openIndexBackfilled;

  if (cache) {
    if (!cache.current) {
      cache.current = ensureOpenPullIndex(ctx).catch((error: unknown) => {
        cache.current = undefined;
        throw error;
      });
    }

    await cache.current;
  } else {
    await ensureOpenPullIndex(ctx);
  }

  const items = await queryAll(ctx, {
    IndexName: TABLE_KEYS.index,
    KeyConditionExpression: "gsi1pk = :open",
    ExpressionAttributeValues: { ":open": INDEX.openPulls },
  });

  return readPullRequests(items).filter((pr) => !pr.done);
};
