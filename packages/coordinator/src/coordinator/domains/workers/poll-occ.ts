import type { ClaimRequest } from "@kado/protocol";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { WorkerRecord } from "../../../substrate/types/org";

type OptionalWorkerMeta =
  ClaimRequest["localModel"] | ClaimRequest["container"] | null | undefined;

const sameMeta = (a: OptionalWorkerMeta, b: OptionalWorkerMeta): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const pausedStateMatches = (
  worker: WorkerRecord,
  request: ClaimRequest,
): boolean =>
  Boolean(worker.paused) === Boolean(request.paused) &&
  (worker.pausedReason ?? "") ===
    (request.paused ? (request.pausedReason ?? "") : "");

const isPollStateUnchanged = (
  worker: WorkerRecord,
  request: ClaimRequest,
  orgs: {
    readonly wanted: ReadonlyArray<string>;
    readonly had: ReadonlyArray<string>;
  },
): boolean =>
  orgs.wanted.join() === orgs.had.join() &&
  pausedStateMatches(worker, request) &&
  sameMeta(worker.localModel, request.localModel) &&
  sameMeta(worker.container, request.container);

const isPollFresh = (worker: WorkerRecord, nowMs: number): boolean =>
  Boolean(worker.polledAt) &&
  nowMs - Date.parse(worker.polledAt ?? "") < 60_000;

const workerReportsCapabilities = (
  worker: WorkerRecord,
  request: ClaimRequest,
): boolean =>
  Boolean(worker.memberOf) ||
  Boolean(request.paused) ||
  Boolean(request.localModel) ||
  Boolean(request.container);

const hasNoPollUpdate = (
  worker: WorkerRecord,
  request: ClaimRequest,
  counts: { readonly wanted: number; readonly had: number },
): boolean =>
  counts.wanted === 0 &&
  counts.had === 0 &&
  !workerReportsCapabilities(worker, request) &&
  !worker.paused;

export const shouldSkipPoll = (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly request: ClaimRequest;
    readonly wanted: ReadonlyArray<string>;
  },
): boolean => {
  const had = [...(args.worker.conversationsFor ?? [])].toSorted();

  if (
    hasNoPollUpdate(args.worker, args.request, {
      wanted: args.wanted.length,
      had: had.length,
    })
  ) {
    return true;
  }

  return (
    isPollFresh(args.worker, ctx.now().getTime()) &&
    isPollStateUnchanged(args.worker, args.request, {
      wanted: args.wanted,
      had,
    })
  );
};

export const buildPollValues = (
  ctx: CoordinatorContext,
  request: ClaimRequest,
  wanted: ReadonlyArray<string>,
) => {
  const paused = Boolean(request.paused);

  return {
    ":c": [...wanted],
    ":now": ctx.now().toISOString(),
    ":p": paused,
    ":pr": paused ? (request.pausedReason ?? "") : "",
    ":l": request.localModel ?? null,
    ":ct": request.container ?? null,
  };
};

export const assertWorkerUnrevoked = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<void> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.worker(workerId),
      ConsistentRead: true,
    }),
  );

  if (!Item || Item.revokedAt) {
    throw new CoordinatorError("unauthorized", "this worker was revoked");
  }
};
