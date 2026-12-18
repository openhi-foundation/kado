import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll, scanType } from "../../../substrate/middleware/store";
import {
  readSlackMentions,
  readSlackUsers,
} from "../../../substrate/types/readers";
import type {
  SlackMention,
  SlackMentionRecord,
  SlackUserRecord,
} from "../../../substrate/types/slack";
import { tryConditional } from "../../../substrate/utils/conditional";

const slackMentionRecords = async (
  ctx: CoordinatorContext,
  login: string,
): Promise<Array<SlackMentionRecord>> =>
  readSlackMentions(
    await queryAll(ctx, {
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": key.slackMention(login, "").pk },
      ConsistentRead: true,
    }),
  );

const pickWinningMention = (
  records: ReadonlyArray<SlackMentionRecord>,
): SlackMentionRecord | undefined =>
  records.reduce<SlackMentionRecord | undefined>(
    (best, candidate) =>
      !best ||
      candidate.at > best.at ||
      (candidate.at === best.at && candidate.user > best.user)
        ? candidate
        : best,
    undefined,
  );

const deleteStaleSlackMentions = async (
  ctx: CoordinatorContext,
  record: SlackMentionRecord,
): Promise<SlackMentionRecord> => {
  const sameTeam = (await slackMentionRecords(ctx, record.login)).filter(
    (old) => old.team === record.team,
  );

  const winner = pickWinningMention(sameTeam) ?? record;

  await Promise.all(
    sameTeam.flatMap((old) =>
      old.user === winner.user
        ? []
        : [
            tryConditional(() =>
              ctx.client.send(
                new DeleteCommand({
                  TableName: ctx.tableName,
                  Key: key.slackMention(record.login, old.user),
                  ConditionExpression: "#at = :oldAt",
                  ExpressionAttributeNames: { "#at": "at" },
                  ExpressionAttributeValues: { ":oldAt": old.at },
                }),
              ),
            ),
          ],
    ),
  );

  return winner;
};

export const putSlackMention = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly login: string;
    readonly user: string;
    readonly by: string;
  },
): Promise<SlackMentionRecord> => {
  const record: SlackMentionRecord = {
    login: input.login.toLowerCase(),
    user: input.user,
    team: input.team,
    by: input.by,
    at: ctx.now().toISOString(),
  };

  await tryConditional(() =>
    ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: {
          ...key.slackMention(record.login, record.user),
          type: "slack_mention",
          ...record,
        },
        ConditionExpression: "attribute_not_exists(pk) OR #at <= :at",
        ExpressionAttributeNames: { "#at": "at" },
        ExpressionAttributeValues: { ":at": record.at },
      }),
    ),
  );

  return deleteStaleSlackMentions(ctx, record);
};

const groupSignedInMentions = (
  records: ReadonlyArray<SlackUserRecord>,
  wanted: Set<string>,
  team: string,
): Map<string, Array<SlackUserRecord>> => {
  const grouped = new Map<string, Array<SlackUserRecord>>();

  records.forEach((record) => {
    const login = record.login.toLowerCase();

    if (!wanted.has(login) || (record.team && record.team !== team)) {
      return;
    }

    grouped.set(login, [...(grouped.get(login) ?? []), record]);
  });

  return grouped;
};

export const slackMentions = async (
  ctx: CoordinatorContext,
  team: string,
  logins: ReadonlyArray<string>,
): Promise<Map<string, SlackMention>> => {
  const wanted = new Set(logins.map((l) => l.toLowerCase()));
  const found = new Map<string, SlackMention>();

  await Promise.all(
    [...wanted].map(async (login) => {
      const told = (await slackMentionRecords(ctx, login)).find(
        (r) => r.team === team,
      );

      if (told) {
        found.set(login, { user: told.user, how: "told" });
      }
    }),
  );

  const allUsers = readSlackUsers(await scanType(ctx, "slack_user"));

  groupSignedInMentions(allUsers, wanted, team).forEach((records, login) => {
    const here = records.filter((r) => r.team === team);
    const pick = here[0] ?? (records.length === 1 ? records[0] : undefined);

    if (pick) {
      found.set(login, { user: pick.user, how: "signed_in" });
    }
  });

  return found;
};
