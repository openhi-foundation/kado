import type { OrgSpend } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { isConditionalFailure } from "../../../errors";
import { INDEX, key, queueFor } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { queryAll } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { readAssignments } from "../../../substrate/types/readers";
import { budgetReached } from "./cap";

const tryReleaseOne = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  seen: Map<string, OrgSpend>,
): Promise<boolean> => {
  if (await budgetReached(ctx, orgOf(assignment.repository), { seen })) {
    return false;
  }

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.assignment(assignment.assignmentId),
        UpdateExpression:
          "SET gsi1pk = :q, gsi1sk = :qsk, updatedAt = :now REMOVE heldAt",
        ConditionExpression: "#state = :queued AND gsi1pk = :h",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: {
          ":q": queueFor(assignment.poolId),
          ":qsk": `${assignment.createdAt}#${assignment.assignmentId}`,
          ":now": ctx.now().toISOString(),
          ":queued": "queued",
          ":h": INDEX.held,
        },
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

interface ReleaseRun {
  readonly seen: Map<string, OrgSpend>;
  released: number;
}

const releaseIfUnderCap = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  run: ReleaseRun,
): Promise<void> => {
  if (await tryReleaseOne(ctx, assignment, run.seen)) {
    run.released += 1;
  }
};

const releaseAllHeld = async (
  ctx: CoordinatorContext,
  held: ReadonlyArray<AssignmentRecord>,
  seen: Map<string, OrgSpend>,
): Promise<number> => {
  const run: ReleaseRun = { seen, released: 0 };

  for (const assignment of held) {
    await releaseIfUnderCap(ctx, assignment, run);
  }

  return run.released;
};

const queryHeldPrefix = (
  ctx: CoordinatorContext,
  prefix?: string,
): Promise<Array<StoredTableItem>> =>
  queryAll(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: prefix
      ? "gsi1pk = :h AND begins_with(gsi1sk, :org)"
      : "gsi1pk = :h",
    ExpressionAttributeValues: prefix
      ? { ":h": INDEX.held, ":org": `${prefix}#` }
      : { ":h": INDEX.held },
  });

const queryHeldItems = async (
  ctx: CoordinatorContext,
  org?: string,
): Promise<Array<StoredTableItem>> => {
  if (!org) {
    return queryHeldPrefix(ctx);
  }

  const scope = await ctx.kadoOrgs.resolve(org);

  const prefixes = [
    ...new Set([scope.id, org.toLowerCase(), ...scope.githubOrgs]),
  ];

  const pages = await Promise.all(
    prefixes.map((prefix) => queryHeldPrefix(ctx, prefix)),
  );

  return pages.flat();
};

export const releaseHeld = async (
  ctx: CoordinatorContext,
  org?: string,
): Promise<number> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "write",
    operation: "releaseHeld",
    owner: org ? org.toLowerCase() : "*",
  });

  const held = readAssignments(await queryHeldItems(ctx, org));

  return releaseAllHeld(ctx, held, new Map());
};
