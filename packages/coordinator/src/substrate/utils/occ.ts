import { z } from "zod";
import { CoordinatorError, isConditionalFailure } from "../../errors";
import type { StoredTableItem } from "../middleware/store";

interface OccState<T> {
  done: boolean;
  value: T | undefined;
}

export interface OccVersionRef {
  readonly version?: number;
  readonly updatedAt?: string;
}

export interface OccCondition {
  readonly ConditionExpression: string;
  readonly ExpressionAttributeNames?: { readonly "#v": string };
  readonly ExpressionAttributeValues?:
    | { readonly ":was": number; readonly ":wasAt": string }
    | { readonly ":was": number }
    | { readonly ":wasAt": string };
}

export const occVersionOf = (
  item: StoredTableItem | undefined,
): number | undefined => z.number().safeParse(item?.version).data;

export const occRefOf = (item: StoredTableItem | undefined): OccVersionRef => ({
  version: occVersionOf(item),
  updatedAt: z.string().safeParse(item?.updatedAt).data,
});

const buildVersionValues = (
  version: number,
  updatedAt: string | undefined,
): OccCondition["ExpressionAttributeValues"] =>
  updatedAt ? { ":was": version, ":wasAt": updatedAt } : { ":was": version };

const existingOccCondition = (
  existing: OccVersionRef,
  prefix: string,
): OccCondition => {
  if (existing.version !== undefined) {
    const suffix = existing.updatedAt ? " AND updatedAt = :wasAt" : "";

    return {
      ConditionExpression: `${prefix}#v = :was${suffix}`,
      ExpressionAttributeNames: { "#v": "version" },
      ExpressionAttributeValues: buildVersionValues(
        existing.version,
        existing.updatedAt,
      ),
    };
  }

  if (existing.updatedAt) {
    return {
      ConditionExpression: `${prefix}attribute_not_exists(#v) AND updatedAt = :wasAt`,
      ExpressionAttributeNames: { "#v": "version" },
      ExpressionAttributeValues: { ":wasAt": existing.updatedAt },
    };
  }

  return {
    ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(#v)",
    ExpressionAttributeNames: { "#v": "version" },
  };
};

export const occCondition = (
  existing: OccVersionRef | undefined,
  requireExists = false,
): OccCondition => {
  if (!existing) {
    return { ConditionExpression: "attribute_not_exists(pk)" };
  }

  const prefix = requireExists ? "attribute_exists(pk) AND " : "";

  return existingOccCondition(existing, prefix);
};

const runOccStep = async <T>(
  step: () => Promise<T | undefined>,
  state: OccState<T>,
): Promise<void> => {
  try {
    const value = await step();

    if (value !== undefined) {
      state.value = value;
      state.done = true;
    }
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }
  }
};

export const retryOcc = async <T>(
  subject: string,
  step: () => Promise<T | undefined>,
): Promise<T> => {
  const state: OccState<T> = { done: false, value: undefined };

  for (let attempt = 0; attempt < 5 && !state.done; attempt += 1) {
    await runOccStep(step, state);
  }

  if (state.value === undefined) {
    throw new CoordinatorError("conflict", `${subject} kept changing`);
  }

  return state.value;
};
