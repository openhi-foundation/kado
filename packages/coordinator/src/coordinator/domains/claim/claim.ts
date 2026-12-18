import type { ClaimRequest, ClaimResponse } from "@kado/protocol";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { capabilitiesOf } from "../../../roles";
import { queueFor } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { WorkerRecord } from "../../../substrate/types/org";
import { CLAIM_SCAN_LIMIT } from "../../../substrate/utils/dynamo";
import { getPool } from "../../../pools/pools";
import { notePoll } from "../workers/poll";
import { buildMembershipField } from "./claim-candidate";
import type { ClaimContext } from "./context";
import { createClaimCaches } from "./context";
import { roomForOther } from "./matching";
import { scanNextCandidate } from "./scan";

interface RoomRef {
  value: Promise<boolean> | undefined;
}

const emptyClaimResponse = (
  retryAfterMs: number,
  membership?: ReturnType<typeof buildMembershipField>,
): ClaimResponse => {
  const base: ClaimResponse = {
    assignment: null,
    lease: null,
    retryAfterMs,
  };

  return membership ? { ...base, ...membership } : base;
};

const buildClaimContext = async (args: {
  readonly deps: CoordinatorContext;
  readonly worker: WorkerRecord;
  readonly request: ClaimRequest;
  readonly roomRef: RoomRef;
}): Promise<ClaimContext> => {
  const member = args.worker.poolId ? undefined : args.worker.memberOf;
  const poolId = args.worker.poolId ?? member;
  const pool = poolId ? await getPool(args.deps, poolId) : undefined;
  const able = capabilitiesOf(args.worker, args.request, pool);

  const asked: ClaimRequest = member
    ? { ...args.request, anyRepository: true }
    : args.request;

  return {
    deps: args.deps,
    worker: args.worker,
    request: args.request,
    asked,
    pool,
    poolId,
    member,
    able,
    caches: createClaimCaches(args.deps, poolId),
    roomForOther: () =>
      (args.roomRef.value ??= roomForOther(args.deps, args.worker.poolId)),
  };
};

const scanPoolQueue = async (args: {
  readonly deps: CoordinatorContext;
  readonly worker: WorkerRecord;
  readonly request: ClaimRequest;
  readonly poolId: string | undefined;
}): Promise<ClaimResponse | undefined> => {
  const { Items = [], LastEvaluatedKey } = await args.deps.client.send(
    new QueryCommand({
      TableName: args.deps.tableName,
      IndexName: "gsi1",
      KeyConditionExpression: "gsi1pk = :q",
      ExpressionAttributeValues: { ":q": queueFor(args.poolId) },
      Limit: CLAIM_SCAN_LIMIT,
    }),
  );

  const roomRef: RoomRef = { value: undefined };
  const ctx = await buildClaimContext({ ...args, roomRef });

  return scanNextCandidate(ctx, {
    scan: [...Items],
    nextKey: LastEvaluatedKey,
  });
};

const idleRetryMs = (deps: CoordinatorContext, worker: WorkerRecord): number =>
  worker.poolId ? Math.min(deps.idlePollMs, 3_000) : deps.idlePollMs;

export const claim = async (
  deps: CoordinatorContext,
  worker: WorkerRecord,
  request: ClaimRequest,
): Promise<ClaimResponse> => {
  await auditStore(deps, {
    store: "leases",
    action: "write",
    operation: "claim",
    owner: "*",
    subject: worker.workerId,
  });

  await notePoll(deps, worker, request);

  const member = worker.poolId ? undefined : worker.memberOf;
  const poolId = worker.poolId ?? member;
  const membership = buildMembershipField(worker, member);

  if (request.paused) {
    return emptyClaimResponse(deps.idlePollMs, membership);
  }

  const claimed = await scanPoolQueue({ deps, worker, request, poolId });

  return claimed ?? emptyClaimResponse(idleRetryMs(deps, worker), membership);
};
