import type { EnrollRequest, EnrollResponse } from "@kado/protocol";
import { PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { newSecret, sha256 } from "../../../ids";
import { key, TABLE_KEYS } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { sendOrThrow } from "../../../substrate/utils/conditional";
import { ttlEpoch } from "../../../substrate/utils/dynamo";
import { createWorkerCredentials } from "../../../substrate/worker-credentials";

export const createGrant = async (
  ctx: CoordinatorContext,
  ttlMinutes = 15,
): Promise<{ code: string; expiresAt: string }> => {
  const code = `kgr_${newSecret()}`;
  const expires = new Date(ctx.now().getTime() + ttlMinutes * 60_000);

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.grant(sha256(code)),
        type: "grant",
        expiresAt: expires.toISOString(),
        [TABLE_KEYS.ttl]: ttlEpoch(expires, 1),
      },
    }),
  );

  return { code, expiresAt: expires.toISOString() };
};

const buildEnrollTx = (
  ctx: CoordinatorContext,
  request: EnrollRequest,
  ids: {
    readonly workerId: string;
    readonly tokenHash: string;
    readonly now: string;
  },
) => [
  {
    Update: {
      TableName: ctx.tableName,
      Key: key.grant(sha256(request.grant)),
      UpdateExpression: "SET usedAt = :now, workerId = :w",
      ConditionExpression:
        "attribute_exists(pk) AND attribute_not_exists(usedAt) AND expiresAt > :now",
      ExpressionAttributeValues: { ":now": ids.now, ":w": ids.workerId },
    },
  },
  {
    Put: {
      TableName: ctx.tableName,
      Item: {
        ...key.worker(ids.workerId),
        type: "worker",
        workerId: ids.workerId,
        machineName: request.machineName,
        platform: request.platform,
        kind: request.kind ?? "laptop",
        versions: request.versions,
        tokenHash: ids.tokenHash,
        enrolledAt: ids.now,
      },
      ConditionExpression: "attribute_not_exists(pk)",
    },
  },
];

export const enrollWorker = async (
  ctx: CoordinatorContext,
  request: EnrollRequest,
): Promise<EnrollResponse> => {
  const creds = createWorkerCredentials();

  const txItems = buildEnrollTx(ctx, request, {
    workerId: creds.workerId,
    tokenHash: creds.tokenHash,
    now: ctx.now().toISOString(),
  });

  await sendOrThrow(
    () => ctx.client.send(new TransactWriteCommand({ TransactItems: txItems })),
    () =>
      new CoordinatorError(
        "unauthorized",
        "enrollment code is invalid, expired, or already used",
      ),
  );

  return { workerId: creds.workerId, token: creds.token };
};
