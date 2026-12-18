import type { ModelSize } from "@kado/protocol";
import { sizeNeeded } from "@kado/protocol";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  headStartOf,
  localAvailable,
  modelsOfWork,
  prefersFree,
  roleOfWork,
} from "../../../roles";
import { queueFor, TABLE_KEYS } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { queryAll } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { PoolRecord } from "../../../substrate/types/org";
import {
  readWorkers,
  tryReadAssignment,
} from "../../../substrate/types/readers";
import {
  memoizePromise,
  queuedAt,
  strip,
} from "../../../substrate/utils/dynamo";
import { getPool } from "../../../pools/pools";
import { getLocalRuns } from "./local-runs";

const MAX_WORKER_SCAN_PAGES = 20;

const LOCAL_WORKER_FILTER =
  "memberOf = :poolId AND attribute_not_exists(poolId) AND attribute_not_exists(revokedAt) AND (attribute_not_exists(paused) OR paused = :false) AND (attribute_not_exists(#local) OR #local <> :false) AND localModel.available = :true AND attribute_exists(polledAt)";

interface WorkerProbeCursor {
  found: boolean;
  pages: number;
  next: StoredTableItem | undefined;
}

const probeWorkerPage = async (
  ctx: CoordinatorContext,
  input: {
    readonly poolId: string;
    readonly needed: ModelSize;
    readonly now: number;
  },
  cursor: WorkerProbeCursor,
): Promise<void> => {
  const page = await ctx.client.send(
    new QueryCommand({
      TableName: ctx.tableName,
      IndexName: TABLE_KEYS.typeIndex,
      KeyConditionExpression: "#type = :type",
      FilterExpression: LOCAL_WORKER_FILTER,
      ExpressionAttributeNames: {
        "#type": TABLE_KEYS.typeAttribute,
        "#local": "local",
      },
      ExpressionAttributeValues: {
        ":type": "worker",
        ":poolId": input.poolId,
        ":false": false,
        ":true": true,
      },
      ExclusiveStartKey: cursor.next,
    }),
  );

  const workers = readWorkers((page.Items ?? []).map(strip));
  cursor.found = workers.some((w) =>
    localAvailable(w, input.poolId, input.now, input.needed),
  );
  cursor.pages += 1;
  cursor.next = page.LastEvaluatedKey;
};

export const localAvailableIn = async (
  ctx: CoordinatorContext,
  poolId: string,
  needed: ModelSize = "small",
): Promise<boolean> => {
  const now = ctx.now().getTime();
  const scan: WorkerProbeCursor = { found: false, pages: 0, next: undefined };

  do {
    await probeWorkerPage(ctx, { poolId, needed, now }, scan);
  } while (!scan.found && scan.next && scan.pages < MAX_WORKER_SCAN_PAGES);

  return scan.found;
};

const StoredString = z.string().catch("");

const queuedElapsedMs = (item: StoredTableItem, nowMs: number): number =>
  nowMs - queuedAt({ gsi1sk: StoredString.parse(item.gsi1sk) });

const isAssignmentInWindow = (
  pool: PoolRecord,
  assignment: AssignmentRecord,
  elapsedMs: number,
): boolean =>
  prefersFree(roleOfWork(assignment), modelsOfWork(assignment)) &&
  elapsedMs < headStartOf(pool, assignment);

const inHeadStart = async (
  ctx: CoordinatorContext,
  input: {
    readonly pool: PoolRecord;
    readonly item: StoredTableItem;
    readonly nowMs: number;
    readonly free: Map<string, Promise<boolean>>;
  },
): Promise<boolean> => {
  const assignment = tryReadAssignment(input.item);

  if (
    !assignment ||
    !isAssignmentInWindow(
      input.pool,
      assignment,
      queuedElapsedMs(input.item, input.nowMs),
    )
  ) {
    return false;
  }

  if ((await getLocalRuns(ctx, assignment.repository))?.stoppedAt) {
    return false;
  }

  const needed = sizeNeeded(roleOfWork(assignment), assignment.tier);

  return memoizePromise(input.free, needed, () =>
    localAvailableIn(ctx, input.pool.poolId, needed),
  );
};

export const localHeadStart = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<number> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "localHeadStart",
    owner: "*",
    subject: poolId,
  });

  const pool = await getPool(ctx, poolId);

  if (!pool) {
    return 0;
  }

  const items = await queryAll(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: "gsi1pk = :q",
    ExpressionAttributeValues: { ":q": queueFor(poolId) },
  });

  const nowMs = ctx.now().getTime();
  const free = new Map<string, Promise<boolean>>();

  const matches = await Promise.all(
    items.map((item) => inHeadStart(ctx, { pool, item, nowMs, free })),
  );

  return matches.filter(Boolean).length;
};
