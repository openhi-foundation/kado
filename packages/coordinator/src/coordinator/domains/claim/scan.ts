import type { ClaimResponse } from "@kado/protocol";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { queueFor } from "../../../table";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { CLAIM_SCAN_LIMIT, kindFilter } from "../../../substrate/utils/dynamo";
import { tryClaimCandidate } from "./claim-candidate";
import type { ClaimContext } from "./context";

const MAX_SCAN_PAGES = 10;

const CONVERSE_SCAN_LIMIT = 100;

interface ScanState {
  readonly scan: Array<StoredTableItem>;
  readonly seen: Set<string>;
  index: number;
  queuePages: number;
  conversePages: number;
  nextKey: StoredTableItem | undefined;
  converseKey: StoredTableItem | undefined;
  lookedPastConverse: boolean;
  claimed: ClaimResponse | undefined;
  done: boolean;
}

const appendUnseen = (
  state: ScanState,
  items: ReadonlyArray<StoredTableItem>,
): void => {
  items
    .filter((item) => !state.seen.has(String(item.assignmentId)))
    .forEach((item) => {
      state.seen.add(String(item.assignmentId));
      state.scan.push(item);
    });
};

const fetchQueueBatch = async (
  ctx: ClaimContext,
  state: ScanState,
  converseOnly: boolean,
): Promise<void> => {
  const q = queueFor(ctx.poolId);
  const startKey = converseOnly ? state.converseKey : state.nextKey;

  const filter = converseOnly
    ? {
        Limit: CONVERSE_SCAN_LIMIT,
        ...kindFilter("conversations", { ":q": q }),
      }
    : { Limit: CLAIM_SCAN_LIMIT, ExpressionAttributeValues: { ":q": q } };

  const { Items = [], LastEvaluatedKey } = await ctx.deps.client.send(
    new QueryCommand({
      TableName: ctx.deps.tableName,
      IndexName: "gsi1",
      KeyConditionExpression: "gsi1pk = :q",
      ExclusiveStartKey: startKey,
      ...filter,
    }),
  );

  appendUnseen(state, Items);

  if (converseOnly) {
    state.converseKey = LastEvaluatedKey;
    state.conversePages += 1;

    return;
  }

  state.nextKey = LastEvaluatedKey;
  state.queuePages += 1;
};

const initConversationCursor = (state: ScanState): void => {
  if (state.lookedPastConverse) {
    return;
  }

  state.lookedPastConverse = true;
  state.converseKey = state.nextKey;
  state.nextKey = undefined;
};

const fetchConversationsPast = async (
  ctx: ClaimContext,
  state: ScanState,
): Promise<void> => {
  initConversationCursor(state);
  const before = state.scan.length;

  while (
    state.scan.length === before &&
    state.converseKey &&
    state.conversePages < MAX_SCAN_PAGES
  ) {
    await fetchQueueBatch(ctx, state, true);
  }

  if (state.scan.length === before) {
    state.done = true;
  }
};

const canScanNextQueuePage = (state: ScanState, room: boolean): boolean =>
  room && Boolean(state.nextKey) && state.queuePages < MAX_SCAN_PAGES;

const loadMoreCandidates = async (
  ctx: ClaimContext,
  state: ScanState,
): Promise<void> => {
  if (!state.nextKey && !state.converseKey) {
    state.done = true;

    return;
  }

  if (canScanNextQueuePage(state, await ctx.roomForOther())) {
    await fetchQueueBatch(ctx, state, false);

    return;
  }

  await fetchConversationsPast(ctx, state);
};

const tryCurrentCandidate = async (
  ctx: ClaimContext,
  state: ScanState,
): Promise<void> => {
  const claimed = await tryClaimCandidate(ctx, state.scan[state.index]);
  state.index += 1;

  if (claimed) {
    state.claimed = claimed;
    state.done = true;
  }
};

const advanceScanStep = (ctx: ClaimContext, state: ScanState): Promise<void> =>
  state.index < state.scan.length
    ? tryCurrentCandidate(ctx, state)
    : loadMoreCandidates(ctx, state);

export const scanNextCandidate = async (
  ctx: ClaimContext,
  initial: {
    readonly scan: ReadonlyArray<StoredTableItem>;
    readonly nextKey: StoredTableItem | undefined;
  },
): Promise<ClaimResponse | undefined> => {
  const state: ScanState = {
    scan: [...initial.scan],
    seen: new Set(initial.scan.map((i) => String(i.assignmentId))),
    index: 0,
    queuePages: 1,
    conversePages: 0,
    nextKey: initial.nextKey,
    converseKey: undefined,
    lookedPastConverse: false,
    claimed: undefined,
    done: false,
  };

  while (!state.done) {
    await advanceScanStep(ctx, state);
  }

  return state.claimed;
};
