import type { DeleteCommandOutput } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../errors";
import type { DynamoTarget } from "./dynamo";

export function tryConditional<T>(
  run: () => Promise<T>,
): Promise<T | undefined>;

export function tryConditional<T, F = T>(
  run: () => Promise<T>,
  onConflict: () => F | Promise<F>,
): Promise<T | F>;

export async function tryConditional<T, F = T>(
  run: () => Promise<T>,
  onConflict?: () => F | Promise<F>,
): Promise<T | F | undefined> {
  try {
    return await run();
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    return onConflict ? await onConflict() : undefined;
  }
}

export const sendOrThrow = <T>(
  run: () => Promise<T>,
  onConflict: () => Error | Promise<Error>,
): Promise<T> =>
  tryConditional(run, async (): Promise<never> => {
    throw await onConflict();
  });

export const deleteExisting = (
  deps: DynamoTarget,
  itemKey: Record<string, string>,
): Promise<DeleteCommandOutput["Attributes"]> =>
  tryConditional(async () => {
    const { Attributes } = await deps.client.send(
      new DeleteCommand({
        TableName: deps.tableName,
        Key: itemKey,
        ConditionExpression: "attribute_exists(pk)",
        ReturnValues: "ALL_OLD",
      }),
    );

    return Attributes;
  });
