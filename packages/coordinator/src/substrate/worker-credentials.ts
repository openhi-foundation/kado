import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../errors";
import { formatWorkerToken, newId, newSecret, sha256 } from "../ids";
import { key } from "../table";
import type { CoordinatorContext } from "./middleware/context";
import { sendOrThrow } from "./utils/conditional";

export interface WorkerCredentials {
  readonly workerId: string;
  readonly tokenHash: string;
  readonly token: string;
}

export const createWorkerCredentials = (): WorkerCredentials => {
  const workerId = newId("wrk");
  const secret = newSecret();

  return {
    workerId,
    tokenHash: sha256(secret),
    token: formatWorkerToken(workerId, secret),
  };
};

export const revokeWorker = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<void> => {
  await sendOrThrow(
    () =>
      ctx.client.send(
        new UpdateCommand({
          TableName: ctx.tableName,
          Key: key.worker(workerId),
          UpdateExpression: "SET revokedAt = if_not_exists(revokedAt, :now)",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":now": ctx.now().toISOString() },
        }),
      ),
    () => new CoordinatorError("not_found", `no worker ${workerId}`),
  );
};
