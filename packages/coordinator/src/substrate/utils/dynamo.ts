import type {
  DynamoDBDocumentClient,
  GetCommandOutput,
} from "@aws-sdk/lib-dynamodb";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import type { NativeAttributeValue } from "@aws-sdk/util-dynamodb";
import { textValue } from "../../text";
import type { WorkKind } from "../types/common";

export interface DynamoTarget {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
}

export const getItem = async (
  deps: DynamoTarget,
  itemKey: Record<string, string>,
  consistentRead?: boolean,
): Promise<GetCommandOutput["Item"]> => {
  const { Item } = await deps.client.send(
    new GetCommand({
      TableName: deps.tableName,
      Key: itemKey,
      ...(consistentRead !== undefined
        ? { ConsistentRead: consistentRead }
        : undefined),
    }),
  );

  return Item;
};

export interface OptionalSetSpec {
  readonly when: boolean;
  readonly set: string;
  readonly remove?: string;
  readonly names?: Record<string, string>;
  readonly values?: Record<string, NativeAttributeValue>;
}

export interface OptionalSetsResult {
  readonly sets: ReadonlyArray<string>;
  readonly removals: ReadonlyArray<string>;
  readonly names: Record<string, string>;
  readonly values: Record<string, NativeAttributeValue>;
}

interface OptionalSetAccumulator {
  readonly sets: Array<string>;
  readonly removals: Array<string>;
  readonly names: Record<string, string>;
  readonly values: Record<string, NativeAttributeValue>;
}

const applyOptionalEntry = (
  out: OptionalSetAccumulator,
  spec: OptionalSetSpec,
): void => {
  if (!spec.when) {
    if (spec.remove) {
      out.removals.push(spec.remove);
      Object.assign(out.names, spec.names);
    }

    return;
  }

  out.sets.push(spec.set);
  Object.assign(out.names, spec.names);
  Object.assign(out.values, spec.values);
};

export const collectOptionalSets = (
  specs: ReadonlyArray<OptionalSetSpec>,
): OptionalSetsResult => {
  const out: OptionalSetAccumulator = {
    sets: [],
    removals: [],
    names: {},
    values: {},
  };

  for (const spec of specs) {
    applyOptionalEntry(out, spec);
  }

  return out;
};

export const DEFAULT_LEASE_MS = 120_000;

export const DEFAULT_IDLE_POLL_MS = 15_000;

export const CLAIM_SCAN_LIMIT = 25;

/** How often the provider's bill is read: each read is a paid call. */
export const RECONCILE_EVERY_MS = 60 * 60_000;

export interface KindFilterClause {
  readonly FilterExpression?: string;
  readonly ExpressionAttributeNames?: Record<string, string>;
  readonly ExpressionAttributeValues: Record<string, string>;
}

/** A count query's filter on an assignment's kind; code runs have none stored. */
export const kindFilter = (
  which: WorkKind | undefined,
  values: Record<string, string>,
): KindFilterClause =>
  which
    ? {
        FilterExpression:
          which === "conversations"
            ? "#kind = :converse"
            : "(attribute_not_exists(#kind) OR #kind <> :converse)",
        ExpressionAttributeNames: { "#kind": "kind" },
        ExpressionAttributeValues: { ...values, ":converse": "converse" },
      }
    : { ExpressionAttributeValues: values };

/** When a queued item joined its queue, from its sort key. */
export const queuedAt = (item: { readonly gsi1sk?: string }): number => {
  const at = Date.parse(textValue.parse(item.gsi1sk ?? "").split("#")[0]);

  return Number.isNaN(at) ? 0 : at;
};

export const strip = <T extends Record<string, unknown>>(item: T) => {
  const { pk: _pk, sk: _sk, gsi1pk: _a, gsi1sk: _b, type: _t, ...rest } = item;

  return rest;
};

export const memoizePromise = <T>(
  cache: Map<string, Promise<T>>,
  cacheKey: string,
  load: () => Promise<T>,
): Promise<T> => {
  const existing = cache.get(cacheKey);

  if (existing) {
    return existing;
  }

  const pending = load();
  cache.set(cacheKey, pending);

  return pending;
};

/** Dollars to a hundredth of a cent, which is all a cap needs. */
export const round4 = (usd: number) => Math.round(usd * 10_000) / 10_000;

export const ttlEpoch = (now: Date, days: number): number =>
  Math.floor(now.getTime() / 1000) + days * 86_400;
