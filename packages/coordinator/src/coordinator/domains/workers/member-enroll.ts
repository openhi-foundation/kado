import type { EnrollRequest, EnrollResponse, ModelSize } from "@kado/protocol";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { getPool } from "../../../pools/pools";
import type { WorkerCredentials } from "../../../substrate/worker-credentials";
import { createWorkerCredentials } from "../../../substrate/worker-credentials";

const buildMemberItem = (
  ctx: CoordinatorContext,
  input: {
    readonly request: Omit<EnrollRequest, "grant" | "kind">;
    readonly membership: {
      readonly pool: string;
      readonly sizes: ReadonlyArray<ModelSize>;
      readonly local: boolean;
    };
    readonly enrolledBy: string;
  },
  creds: WorkerCredentials,
) => {
  const sizes = input.membership.sizes.length
    ? input.membership.sizes
    : (["small"] as const);

  return {
    ...key.worker(creds.workerId),
    type: "worker",
    workerId: creds.workerId,
    machineName: input.request.machineName,
    platform: input.request.platform,
    kind: "laptop",
    versions: input.request.versions,
    tokenHash: creds.tokenHash,
    enrolledAt: ctx.now().toISOString(),
    enrolledBy: input.enrolledBy,
    memberOf: input.membership.pool,
    levels: [...new Set(sizes)],
    local: input.membership.local,
  };
};

export const enrollMember = async (
  ctx: CoordinatorContext,
  input: {
    readonly request: Omit<EnrollRequest, "grant" | "kind">;
    readonly membership: {
      readonly pool: string;
      readonly sizes: ReadonlyArray<ModelSize>;
      readonly local: boolean;
    };
    readonly enrolledBy: string;
  },
): Promise<EnrollResponse> => {
  const pool = await getPool(ctx, input.membership.pool);

  if (!pool || pool.status !== "active") {
    throw new CoordinatorError("not_found", `no pool ${input.membership.pool}`);
  }

  const creds = createWorkerCredentials();

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: buildMemberItem(ctx, input, creds),
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );

  return { workerId: creds.workerId, token: creds.token };
};
