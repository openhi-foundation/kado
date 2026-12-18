import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  FollowUpRecord,
  PullRequestRecord,
} from "../../../substrate/types/github";
import { getPullRequest } from "./records";

interface FollowUpChangeInput {
  readonly repository: string;
  readonly number: number;
  readonly change: (
    current: FollowUpRecord | undefined,
    record: PullRequestRecord,
  ) => FollowUpRecord | undefined;
}

const commitFollowUpVersion = async (
  ctx: CoordinatorContext,
  args: {
    readonly input: FollowUpChangeInput;
    readonly stored: FollowUpRecord;
    readonly version: number | undefined;
  },
): Promise<boolean> => {
  const values =
    args.version !== undefined
      ? { ":next": args.stored, ":v": args.version }
      : { ":next": args.stored };

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.pullRequest(args.input.repository, args.input.number),
        UpdateExpression: "SET #f = :next",
        ConditionExpression:
          args.version === undefined
            ? "attribute_exists(pk) AND attribute_not_exists(#f.#v)"
            : "attribute_exists(pk) AND #f.#v = :v",
        ExpressionAttributeNames: { "#f": "followUp", "#v": "version" },
        ExpressionAttributeValues: values,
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

type FollowUpAttempt =
  | { readonly done: true; readonly value: FollowUpRecord | undefined }
  | { readonly done: false };

const saveFollowUpNext = async (
  ctx: CoordinatorContext,
  args: {
    readonly input: FollowUpChangeInput;
    readonly current: FollowUpRecord | undefined;
    readonly next: FollowUpRecord;
  },
): Promise<FollowUpAttempt> => {
  const version = args.current?.version;

  const stored = structuredClone({
    ...args.next,
    version: (version ?? 0) + 1,
  });

  const saved = await commitFollowUpVersion(ctx, {
    input: args.input,
    stored,
    version,
  });

  return saved ? { done: true, value: stored } : { done: false };
};

const tryUpdateFollowUpOnce = async (
  ctx: CoordinatorContext,
  input: FollowUpChangeInput,
): Promise<FollowUpAttempt> => {
  const record = await getPullRequest(ctx, input.repository, input.number);

  if (!record) {
    return { done: true, value: undefined };
  }

  const next = input.change(record.followUp, record);

  return next
    ? saveFollowUpNext(ctx, { input, current: record.followUp, next })
    : { done: true, value: record.followUp };
};

const retryFollowUpChange = async (
  ctx: CoordinatorContext,
  input: FollowUpChangeInput,
  remaining: number,
): Promise<FollowUpRecord | undefined> => {
  if (remaining <= 0) {
    throw new CoordinatorError(
      "conflict",
      `PR ${input.repository}#${input.number} kept changing; its follow-up was not saved`,
    );
  }

  const result = await tryUpdateFollowUpOnce(ctx, input);

  return result.done
    ? result.value
    : retryFollowUpChange(ctx, input, remaining - 1);
};

export const changeFollowUp = (
  ctx: CoordinatorContext,
  input: FollowUpChangeInput,
): Promise<FollowUpRecord | undefined> => retryFollowUpChange(ctx, input, 8);

export const countTouch = async (
  ctx: CoordinatorContext,
  input: {
    readonly repository: string;
    readonly number: number;
    readonly feedbackId: string;
  },
): Promise<void> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.pullRequest(input.repository, input.number),
        UpdateExpression:
          "SET touchIds = list_append(if_not_exists(touchIds, :none), :id), touches = if_not_exists(touches, :zero) + :one",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(touchIds) OR NOT contains(touchIds, :feedback))",
        ExpressionAttributeValues: {
          ":none": [],
          ":id": [input.feedbackId],
          ":feedback": input.feedbackId,
          ":zero": 0,
          ":one": 1,
        },
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }
  }
};
