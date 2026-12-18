import type { OrgSpend } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { atCap, monthOf, WARN_AT } from "../../../budget";
import { isConditionalFailure } from "../../../errors";
import type { KadoOrgScope } from "../../../kado-orgs";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { queryAll } from "../../../substrate/middleware/store";
import { listOwners } from "../../../pools/owners";
import { spendFor } from "./spend-view";

export const listSpend = async (
  ctx: CoordinatorContext,
): Promise<Array<OrgSpend>> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "read",
    operation: "listSpend",
    owner: "*",
  });

  const month = monthOf(ctx.now());

  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": `SPEND#${month}` },
  });

  const logins = new Set([
    ...items.filter((i) => i.type === "spend").map((i) => String(i.org)),
    ...(await listOwners(ctx)).map((o) => o.owner.toLowerCase()),
  ]);

  const ownerScopes = await Promise.all(
    [...logins].map((githubOwner) => ctx.kadoOrgs.kadoOrgFor({ githubOwner })),
  );

  const kadoList = await ctx.kadoOrgs.list();

  const kadoScopes = await Promise.all(
    kadoList.map((org) => ctx.kadoOrgs.kadoOrgFor({ id: org.id })),
  );

  const scopes = new Map([...ownerScopes, ...kadoScopes].map((s) => [s.pk, s]));

  const sorted = [...scopes.values()].toSorted((a, b) =>
    a.id.localeCompare(b.id),
  );

  return Promise.all(sorted.map((scope) => spendFor(ctx, scope)));
};

const pickNoticeKind = (
  spend: OrgSpend,
  item: StoredTableItem | undefined,
): "warn" | "cap" | undefined => {
  if (atCap(spend)) {
    return "cap";
  }

  const warnDue = !item?.warnedAt && spend.costUsd >= spend.capUsd * WARN_AT;

  return warnDue ? "warn" : undefined;
};

const tryClaimNotice = async (
  ctx: CoordinatorContext,
  noticeKey: ReturnType<typeof key.spend>,
  kind: "warn" | "cap",
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: noticeKey,
        UpdateExpression:
          kind === "cap"
            ? "SET cappedAt = :now, warnedAt = if_not_exists(warnedAt, :now)"
            : "SET warnedAt = :now",
        ConditionExpression:
          kind === "cap"
            ? "attribute_not_exists(cappedAt)"
            : "attribute_not_exists(warnedAt)",
        ExpressionAttributeValues: { ":now": ctx.now().toISOString() },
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

const noticeKeyFor = (scope: KadoOrgScope, month: string) =>
  scope.seeded ? key.kadoSpend(month, scope.id) : key.spend(month, scope.id);

const tryTakeBudgetNotice = async (
  ctx: CoordinatorContext,
  input: {
    readonly scope: KadoOrgScope;
    readonly month: string;
    readonly notices: Map<string, StoredTableItem>;
  },
): Promise<{ kind: "warn" | "cap"; spend: OrgSpend } | undefined> => {
  const noticeKey = noticeKeyFor(input.scope, input.month);
  const item = input.notices.get(noticeKey.sk);

  if (item?.cappedAt) {
    return undefined;
  }

  const spend = await spendFor(ctx, input.scope);
  const kind = pickNoticeKind(spend, item);

  if (!kind) {
    return undefined;
  }

  return (await tryClaimNotice(ctx, noticeKey, kind))
    ? { kind, spend }
    : undefined;
};

export const dueBudgetNotices = async (
  ctx: CoordinatorContext,
): Promise<Array<{ kind: "warn" | "cap"; spend: OrgSpend }>> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "write",
    operation: "dueBudgetNotices",
    owner: "*",
  });

  const month = monthOf(ctx.now());

  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": `SPEND#${month}` },
  });

  const notices = new Map(items.map((i) => [String(i.sk), i]));
  const spendItems = items.filter((i) => i.type === "spend");

  const resolved = await Promise.all(
    spendItems.map((i) =>
      ctx.kadoOrgs.kadoOrgFor({ githubOwner: String(i.org) }),
    ),
  );

  const scopes = new Map(resolved.map((s) => [s.pk, s]));

  const results = await Promise.all(
    [...scopes.values()].map((scope) =>
      tryTakeBudgetNotice(ctx, { scope, month, notices }),
    ),
  );

  return results.filter(
    (entry): entry is { kind: "warn" | "cap"; spend: OrgSpend } =>
      entry !== undefined,
  );
};
