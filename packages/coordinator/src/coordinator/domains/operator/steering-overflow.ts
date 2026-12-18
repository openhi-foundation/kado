import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  AssignmentRecord,
  SteeringRecord,
} from "../../../substrate/types/assignment";
import {
  MAX_STEERING_FOLDED_IDS,
  MAX_STEERING_OVERFLOW_CHARS,
  STEERING_OVERFLOW_AUTHOR,
  STEERING_OVERFLOW_ID,
} from "../../../substrate/types/assignment";
import type { SteerMessage } from "./steering";

const buildOverflowItem = (
  body: string,
  foldedIds: ReadonlyArray<string>,
  at: string,
) => ({
  id: STEERING_OVERFLOW_ID,
  author: STEERING_OVERFLOW_AUTHOR,
  body,
  folded: [...foldedIds],
  at,
  queued: true,
});

const resolveOverflowBody = (args: {
  readonly last: SteeringRecord;
  readonly folded: boolean;
  readonly author: string;
  readonly bodyPart: string;
}): string => {
  const prefix = args.folded ? `${args.last.body}\n\n` : "";

  return `${prefix}${args.author}: ${args.bodyPart}`.slice(
    0,
    MAX_STEERING_OVERFLOW_CHARS,
  );
};

const advanceOverflowAt = (prevAt: string, candidateAt: string): string => {
  if (candidateAt > prevAt) {
    return candidateAt;
  }

  const parsedPrev = Date.parse(prevAt);
  const baseMs = Number.isFinite(parsedPrev) ? parsedPrev : 0;

  return new Date(baseMs + 1).toISOString();
};

const buildFoldUpdate = (args: {
  readonly assignment: AssignmentRecord;
  readonly stored: ReadonlyArray<SteeringRecord>;
  readonly message: Pick<SteerMessage, "id" | "author">;
  readonly record: SteeringRecord;
}) => {
  const taken = args.stored.length;
  const last = args.stored[taken - 1];
  const folded = last.id === STEERING_OVERFLOW_ID;
  const prevFolded = folded ? (last.folded ?? []) : [];

  const foldedIds = [...prevFolded, args.message.id].slice(
    -MAX_STEERING_FOLDED_IDS,
  );

  const body = resolveOverflowBody({
    last,
    folded,
    author: args.message.author,
    bodyPart: args.record.body,
  });

  const nextAt = advanceOverflowAt(last.at, args.record.at);

  const expr = folded
    ? `SET steering[${taken - 1}].body = :body, steering[${taken - 1}].folded = :folded, steering[${taken - 1}].#at = :now, updatedAt = :now`
    : "SET steering = list_append(steering, :message), updatedAt = :now";

  const baseValues = {
    ":now": nextAt,
    ":state": args.assignment.state,
    ":size": taken,
    ":prevAt": last.at,
  };

  const overflow = buildOverflowItem(body, foldedIds, nextAt);

  const values = folded
    ? { ...baseValues, ":body": body, ":folded": foldedIds }
    : { ...baseValues, ":message": [overflow] };

  return { expr, values, taken };
};

const isAlreadyFolded = (
  stored: ReadonlyArray<SteeringRecord>,
  messageId: string,
): boolean => {
  const last = stored.at(-1);

  if (!last) {
    return false;
  }

  return (
    last.id === STEERING_OVERFLOW_ID &&
    Boolean(last.folded?.includes(messageId))
  );
};

const commitFoldUpdate = (
  ctx: CoordinatorContext,
  assignmentId: string,
  update: ReturnType<typeof buildFoldUpdate>,
) =>
  ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.assignment(assignmentId),
      UpdateExpression: update.expr,
      ConditionExpression: `#state = :state AND size(steering) = :size AND steering[${update.taken - 1}].#at = :prevAt`,
      ExpressionAttributeNames: { "#state": "state", "#at": "at" },
      ExpressionAttributeValues: update.values,
    }),
  );

export const foldSteeringOverflow = async (
  ctx: CoordinatorContext,
  args: {
    readonly assignment: AssignmentRecord;
    readonly message: SteerMessage;
    readonly record: SteeringRecord;
  },
): Promise<"queued" | "conflict"> => {
  const stored = args.assignment.steering ?? [];

  if (isAlreadyFolded(stored, args.message.id)) {
    return "queued";
  }

  const update = buildFoldUpdate({
    assignment: args.assignment,
    stored,
    message: args.message,
    record: args.record,
  });

  try {
    await commitFoldUpdate(ctx, args.assignment.assignmentId, update);

    return "queued";
  } catch (error) {
    if (isConditionalFailure(error)) {
      return "conflict";
    }

    throw error;
  }
};
