import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { CoordinatorError } from "../errors";
import { newId } from "../ids";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import {
  ChannelNote,
  MAX_CHANNEL_NOTE_CHARS,
  MAX_CHANNEL_NOTES,
} from "../substrate/types/slack";
import { occCondition, occRefOf, retryOcc } from "../substrate/utils/occ";

const readChannelNotesState = async (
  ctx: CoordinatorContext,
  team: string,
  channel: string,
) => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.slackChannelNotes(team, channel),
      ConsistentRead: true,
    }),
  );

  const parsed = z.array(ChannelNote).safeParse(Item?.notes);

  return {
    existing: Item ? occRefOf(Item) : undefined,
    notes: parsed.success ? parsed.data : [],
  };
};

export const getChannelNotes = async (
  ctx: CoordinatorContext,
  team: string,
  channel: string,
): Promise<Array<ChannelNote>> =>
  (await readChannelNotesState(ctx, team, channel)).notes;

const writeChannelNotes = async (
  ctx: CoordinatorContext,
  args: {
    readonly team: string;
    readonly channel: string;
    readonly notes: ReadonlyArray<ChannelNote>;
    readonly existing: ReturnType<typeof occRefOf> | undefined;
  },
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.slackChannelNotes(args.team, args.channel),
        type: "slack_channel_notes",
        team: args.team,
        channel: args.channel,
        notes: args.notes,
        version: (args.existing?.version ?? 0) + 1,
        updatedAt: ctx.now().toISOString(),
      },
      ...occCondition(args.existing, true),
    }),
  );
};

export const addChannelNote = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly channel: string;
    readonly text: string;
    readonly by: string;
  },
): Promise<ChannelNote> => {
  const trimmed = input.text.trim();

  if (!trimmed) {
    throw new CoordinatorError("bad_request", "empty note");
  }

  if (trimmed.length > MAX_CHANNEL_NOTE_CHARS) {
    throw new CoordinatorError(
      "bad_request",
      `notes are at most ${MAX_CHANNEL_NOTE_CHARS} characters`,
    );
  }

  const note: ChannelNote = {
    id: newId("cn").slice(0, 11),
    text: trimmed,
    by: input.by,
    at: ctx.now().toISOString(),
  };

  return retryOcc("channel notes", async () => {
    const current = await readChannelNotesState(ctx, input.team, input.channel);

    await writeChannelNotes(ctx, {
      team: input.team,
      channel: input.channel,
      notes: [...current.notes, note].slice(-MAX_CHANNEL_NOTES),
      existing: current.existing,
    });

    return note;
  });
};

export const removeChannelNote = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly channel: string;
    readonly id: string;
  },
): Promise<boolean> =>
  (await retryOcc("channel notes", async () => {
    const current = await readChannelNotesState(ctx, input.team, input.channel);
    const kept = current.notes.filter((n) => n.id !== input.id);

    if (kept.length === current.notes.length) {
      return "missing";
    }

    await writeChannelNotes(ctx, {
      team: input.team,
      channel: input.channel,
      notes: kept,
      existing: current.existing,
    });

    return "removed";
  })) === "removed";
