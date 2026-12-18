import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import type { MonthBill } from "../../../billing";
import type { DayGap } from "../../../budget";
import { dayGap, monthOf } from "../../../budget";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { acquireLock, releaseLock } from "../../../substrate/middleware/locks";
import { queryAll } from "../../../substrate/middleware/store";
import { RECONCILE_EVERY_MS, round4 } from "../../../substrate/utils/dynamo";
import { applyMonthRows, rowOwnSpend } from "./reconcile-rows";

const RECONCILE_LOCK = { ttlMs: 60_000, waitMs: 30_000 } as const;

const loadDueBill = async (
  ctx: CoordinatorContext,
  month: string,
  bill: MonthBill,
): Promise<number | undefined> => {
  const now = ctx.now();

  const recorded = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.reconciliation(month),
    }),
  );

  const stale =
    Date.parse(String(recorded.Item?.checkedAt ?? "")) >
    now.getTime() - RECONCILE_EVERY_MS;

  return stale ? undefined : bill(month);
};

const runReconcileMonth = async (
  ctx: CoordinatorContext,
  month: string,
  bill: MonthBill,
): Promise<({ month: string } & DayGap) | undefined> => {
  const billUsd = await loadDueBill(ctx, month, bill);

  if (billUsd === undefined) {
    return undefined;
  }

  const rows = (
    await queryAll(ctx, {
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `SPEND#${month}` },
    })
  ).filter((i) => i.type === "spend");

  const kadoUsd = round4(rows.reduce((sum, i) => sum + rowOwnSpend(i), 0));
  const gap = dayGap(kadoUsd, billUsd);
  const missing = gap.exceeded ? Math.max(0, gap.useUsd - kadoUsd) : 0;
  const added = await applyMonthRows(ctx, { rows, kadoUsd, missing });

  if (added === undefined) {
    return undefined;
  }

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.reconciliation(month),
        type: "reconciliation",
        month,
        ...gap,
        addedUsd: round4(added),
        checkedAt: ctx.now().toISOString(),
      },
    }),
  );

  return { month, ...gap };
};

const reconcileMonth = async (
  ctx: CoordinatorContext,
  month: string,
  bill: MonthBill,
): Promise<({ month: string } & DayGap) | undefined> => {
  const lockName = `reconcile-spend:${month}`;

  const owner = await acquireLock(ctx, {
    name: lockName,
    ...RECONCILE_LOCK,
  });

  if (!owner) {
    return undefined;
  }

  try {
    return await runReconcileMonth(ctx, month, bill);
  } finally {
    await releaseLock(ctx, lockName, owner);
  }
};

export const reconcileSpend = async (
  ctx: CoordinatorContext,
  bill: MonthBill,
): Promise<Array<{ month: string } & DayGap>> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "write",
    operation: "reconcileSpend",
    owner: "*",
  });

  const now = ctx.now();
  const months = [monthOf(now)];

  if (now.getUTCDate() <= 2) {
    months.push(monthOf(new Date(now.getTime() - 3 * 86_400_000)));
  }

  const results = await Promise.all(
    months.map((month) => reconcileMonth(ctx, month, bill)),
  );

  return results.filter(
    (entry): entry is { month: string } & DayGap => entry !== undefined,
  );
};

export const spendGap = async (
  ctx: CoordinatorContext,
): Promise<
  ({ month: string } & DayGap & { checkedAt: string }) | undefined
> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "read",
    operation: "spendGap",
    owner: "*",
  });

  const month = monthOf(ctx.now());

  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.reconciliation(month),
    }),
  );

  if (!Item?.exceeded) {
    return undefined;
  }

  return {
    month,
    kadoUsd: Number(Item.kadoUsd),
    billUsd: Number(Item.billUsd),
    gapUsd: Number(Item.gapUsd),
    gapShare: Number(Item.gapShare),
    useUsd: Number(Item.useUsd),
    exceeded: true,
    checkedAt: String(Item.checkedAt ?? ""),
  };
};
