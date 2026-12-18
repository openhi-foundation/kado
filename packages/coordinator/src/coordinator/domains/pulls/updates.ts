import type { NativeAttributeValue } from "@aws-sdk/util-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { key, openPullIndex } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { cardRef, logEvent, pullRef } from "../../../substrate/middleware/ocel";
import { getTask } from "../tasks/queries";
import type { PullRequestPatch } from "./records";
import { getPullRequest } from "./records";

const addPatchEntries = (fields: PullRequestPatch) => {
  const entries = Object.entries(fields).filter(
    ([, value]) => value !== undefined,
  );

  const names = Object.fromEntries(entries.map(([f]) => [`#${f}`, f]));
  const setEntries = entries.filter(([, value]) => value !== null);

  const remove = entries
    .filter(([, value]) => value === null)
    .map(([f]) => `#${f}`);

  const values = Object.fromEntries(
    setEntries.map(([f, value]): [string, NativeAttributeValue] => [
      `:${f}`,
      value,
    ]),
  );

  const set = setEntries.map(([f]) => `#${f} = :${f}`);

  return { names, values, set, remove };
};

const buildPullUpdate = (
  repository: string,
  number: number,
  fields: PullRequestPatch,
) => {
  const { names, values, set, remove } = addPatchEntries(fields);

  if (fields.done === true) {
    return {
      names: { ...names, "#gsi1pk": "gsi1pk", "#gsi1sk": "gsi1sk" },
      values,
      set,
      remove: [...remove, "#gsi1pk", "#gsi1sk"],
    };
  }

  if (fields.done === false) {
    const index = openPullIndex(repository, number);

    return {
      names: { ...names, "#gsi1pk": "gsi1pk", "#gsi1sk": "gsi1sk" },
      values: { ...values, ":gsi1pk": index.gsi1pk, ":gsi1sk": index.gsi1sk },
      set: [...set, "#gsi1pk = :gsi1pk", "#gsi1sk = :gsi1sk"],
      remove,
    };
  }

  return { names, values, set, remove };
};

const logPullMerged = async (
  ctx: CoordinatorContext,
  args: {
    readonly repository: string;
    readonly number: number;
    readonly mergedAt: string;
  },
): Promise<void> => {
  const readTask = ctx.readTask ?? ((id: string) => getTask(ctx, id));

  await logEvent(ctx.events, orgOf(args.repository), async () => {
    const record = await getPullRequest(ctx, args.repository, args.number);

    return {
      id: `pull_request_merged:${args.repository.toLowerCase()}#${args.number}`,
      type: "pull_request_merged",
      time: args.mergedAt,
      objects: [
        pullRef(args.repository, args.number),
        ...(record ? [await cardRef(readTask, record.taskId)] : []),
      ],
    };
  });
};

const formatPullUpdateExpr = (
  set: ReadonlyArray<string>,
  remove: ReadonlyArray<string>,
): string =>
  [
    set.length ? `SET ${set.join(", ")}` : "",
    remove.length ? `REMOVE ${remove.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" ");

export const updatePullRequest = async (
  ctx: CoordinatorContext,
  input: {
    readonly repository: string;
    readonly number: number;
    readonly fields: PullRequestPatch;
  },
): Promise<void> => {
  const { names, values, set, remove } = buildPullUpdate(
    input.repository,
    input.number,
    input.fields,
  );

  if (set.length === 0 && remove.length === 0) {
    return;
  }

  const baseCommand = {
    TableName: ctx.tableName,
    Key: key.pullRequest(input.repository, input.number),
    UpdateExpression: formatPullUpdateExpr(set, remove),
    ConditionExpression: "attribute_exists(pk)",
    ExpressionAttributeNames: names,
  };

  await ctx.client.send(
    new UpdateCommand(
      set.length
        ? { ...baseCommand, ExpressionAttributeValues: values }
        : baseCommand,
    ),
  );

  if (input.fields.mergedAt) {
    await logPullMerged(ctx, {
      repository: input.repository,
      number: input.number,
      mergedAt: input.fields.mergedAt,
    });
  }
};
