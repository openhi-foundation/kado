import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { TableKey } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { round4 } from "../../../substrate/utils/dynamo";

export const rowOwnSpend = (row: StoredTableItem): number =>
  Math.max(
    0,
    Number(row.costUsd ?? 0) -
      Number(row.reconciledUsd ?? 0) -
      Number(row.imageUsd ?? 0),
  );

const buildAdjustValues = (row: StoredTableItem, share: number) => {
  const delta = round4(share - Number(row.reconciledUsd ?? 0));
  const base = { ":delta": delta };

  const withWas = row.reconciledUsd
    ? { ...base, ":was": Number(row.reconciledUsd) }
    : base;

  return share > 0 ? { ...withWas, ":share": share } : withWas;
};

const adjustSpendRow = async (
  ctx: CoordinatorContext,
  row: StoredTableItem,
  share: number,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: TableKey.parse(row),
        UpdateExpression:
          share > 0
            ? "SET reconciledUsd = :share ADD costUsd :delta"
            : "REMOVE reconciledUsd ADD costUsd :delta",
        ConditionExpression: row.reconciledUsd
          ? "reconciledUsd = :was"
          : "attribute_exists(pk) AND attribute_not_exists(reconciledUsd)",
        ExpressionAttributeValues: buildAdjustValues(row, share),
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

const rowShare = (
  row: StoredTableItem,
  kadoUsd: number,
  missing: number,
): number =>
  missing > 0 && kadoUsd > 0
    ? round4((missing * rowOwnSpend(row)) / kadoUsd)
    : 0;

const syncSpendRowShare = async (
  ctx: CoordinatorContext,
  row: StoredTableItem,
  share: number,
): Promise<boolean> =>
  share === round4(Number(row.reconciledUsd ?? 0))
    ? true
    : adjustSpendRow(ctx, row, share);

interface ApplyRowsState {
  readonly kadoUsd: number;
  readonly missing: number;
  total: number;
  failed: boolean;
}

const applySingleMonthRow = async (
  ctx: CoordinatorContext,
  row: StoredTableItem | undefined,
  state: ApplyRowsState,
): Promise<void> => {
  if (!row) {
    return;
  }

  const share = rowShare(row, state.kadoUsd, state.missing);

  if (!(await syncSpendRowShare(ctx, row, share))) {
    state.failed = true;

    return;
  }

  state.total += share;
};

export const applyMonthRows = async (
  ctx: CoordinatorContext,
  input: {
    readonly rows: ReadonlyArray<StoredTableItem>;
    readonly kadoUsd: number;
    readonly missing: number;
  },
): Promise<number | undefined> => {
  const state: ApplyRowsState = {
    kadoUsd: input.kadoUsd,
    missing: input.missing,
    total: 0,
    failed: false,
  };

  for (let i = 0; i < input.rows.length && !state.failed; i++) {
    await applySingleMonthRow(ctx, input.rows[i], state);
  }

  return state.failed ? undefined : state.total;
};
