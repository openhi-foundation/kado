import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LeaseRef } from "@kado/protocol";
import { PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AuditEvent, DynamoDbLocal, IngressEnvelope } from "../src";
import {
  Coordinator,
  CoordinatorError,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  createDocumentClient,
  createTable,
  startDynamoDbLocal,
} from "../src";
import { MAX_STEER_RETRIES } from "../src/coordinator/domains/operator/steering";
import { MAX_STEERING_RECORDS } from "../src/substrate/types/assignment";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const claimAll = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const leaseOf = (
  claim: Awaited<ReturnType<Coordinator["claim"]>>,
): LeaseRef => ({
  attemptId: claim.lease!.attemptId,
  generation: claim.lease!.generation,
});

const conditionalError = () =>
  Object.assign(new Error("The conditional request failed"), {
    name: "ConditionalCheckFailedException",
  });

const createBarrier = (parties: number) => {
  let arrived = 0;
  const { promise, resolve } = Promise.withResolvers<void>();

  return async () => {
    arrived += 1;
    if (arrived >= parties) {
      resolve();
    }

    await promise;
  };
};

const attachUpdateFailures = (
  client: DynamoDBDocumentClient,
  failUpdates: number,
) => {
  let remaining = failUpdates;
  let calls = 0;

  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName === "UpdateItemCommand") {
        calls += 1;
        if (remaining > 0) {
          remaining -= 1;
          throw conditionalError();
        }
      }

      return next(args);
    },
    { step: "initialize", name: "fail-updates" },
  );

  return () => calls;
};

const attachQueryBarrier = (
  client: DynamoDBDocumentClient,
  parties: number,
) => {
  const barrier = createBarrier(parties);

  client.middlewareStack.add(
    (next, context) => async (args) => {
      const result = await next(args);
      if (context.commandName === "QueryCommand") {
        await barrier();
      }

      return result;
    },
    { step: "initialize", name: "query-barrier" },
  );
};

const attachGetBarrier = (client: DynamoDBDocumentClient, parties: number) => {
  let reads = 0;
  const barrier = createBarrier(parties);

  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName !== "GetItemCommand") {
        return next(args);
      }

      reads += 1;
      const idx = reads;
      const result = await next(args);
      if (idx <= parties) {
        await barrier();
      }

      return result;
    },
    { step: "initialize", name: "get-barrier" },
  );

  return {
    getReads: () => reads,
    detach: () => client.middlewareStack.remove("get-barrier"),
  };
};

const setup = async (
  options: {
    readonly tickMs?: number;
    readonly barrierQueries?: number;
  } = {},
) => {
  const tableName = `kado-steer-test-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });

  if (options.barrierQueries) {
    attachQueryBarrier(client, options.barrierQueries);
  }

  const audits: Array<AuditEvent> = [];
  let nowMs = Date.parse("2026-10-26T12:00:00.000Z");
  const tickMs = options.tickMs ?? 0;
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-steer-art-")),
    ),
    leaseMs: 60_000,
    now: () => {
      const current = new Date(nowMs);
      nowMs += tickMs;
      return current;
    },
    audit: (event) => {
      audits.push(event);
    },
  });

  const startSteerable = async () => {
    const { assignmentId } = await coordinator.createTask({
      source: { kind: "operator", deliveryId: "d1" },
      title: "Fix it",
      instructions: "{}",
      repository: "kado",
    });
    const { code } = await coordinator.createGrant();
    const { token } = await coordinator.enroll({
      grant: code,
      machineName: "laptop",
      platform: "darwin",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    const worker = await coordinator.authenticateWorker(token);
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, {
      ...leaseOf(claim),
      steering: true,
    });
    return assignmentId;
  };

  return {
    coordinator,
    client,
    audits,
    startSteerable,
  };
};

const envelope = (deliveryId: string, receivedAt: string): IngressEnvelope => ({
  source: "slack",
  deliveryId,
  receivedAt,
  payload: { text: deliveryId },
});

const fillToOverflow = async (
  coordinator: Coordinator,
  assignmentId: string,
) => {
  for (let i = 0; i < MAX_STEERING_RECORDS; i++) {
    await coordinator.steer(assignmentId, {
      id: `m${i}`,
      author: "sam",
      body: "fill",
    });
  }

  return coordinator.steer(assignmentId, {
    id: "x0",
    author: "sam",
    body: "initial overflow",
  });
};

const raceOverflowPair = async (
  s: Awaited<ReturnType<typeof setup>>,
  assignmentId: string,
  bodies: readonly [string, string],
) => {
  const barrier = attachGetBarrier(s.client, 2);

  try {
    const outcomes = await Promise.all([
      s.coordinator.steer(assignmentId, {
        id: "x1",
        author: "alice",
        body: bodies[0],
      }),
      s.coordinator.steer(assignmentId, {
        id: "x2",
        author: "bob",
        body: bodies[1],
      }),
    ]);

    return { outcomes, reads: barrier.getReads() };
  } finally {
    barrier.detach();
  }
};

const expectConflict = async (
  run: Promise<unknown>,
): Promise<CoordinatorError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof CoordinatorError) {
      return error;
    }
    throw error;
  }

  throw new Error("expected CoordinatorError to be thrown");
};

describe("takeSlackRequests concurrency", () => {
  it("claims each held request once even when concurrent queries see the same rows", async () => {
    const { coordinator } = await setup({ barrierQueries: 2 });
    await coordinator.holdSlackRequest(
      "U1",
      envelope("d1", "2026-10-26T12:00:01.000Z"),
    );
    await coordinator.holdSlackRequest(
      "U1",
      envelope("d2", "2026-10-26T12:00:02.000Z"),
    );

    const [first, second] = await Promise.all([
      coordinator.takeSlackRequests("U1"),
      coordinator.takeSlackRequests("U1"),
    ]);

    const claimedIds = [...first, ...second]
      .map((item) => item.deliveryId)
      .toSorted();

    expect(claimedIds).toEqual(["d1", "d2"]);
    expect(await coordinator.takeSlackRequests("U1")).toEqual([]);
  });
});

describe("checkins.noteReply concurrency", () => {
  it("records checkin replies once when concurrent replies race", async () => {
    const { coordinator } = await setup();
    await coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await coordinator.checkins.addAsks("T1", "UKAI", [
      "acme/app#3",
      "acme/app#4",
    ]);
    await coordinator.checkins.putUrgentDm("T1", "UKAI", { channel: "D1" });

    await Promise.all([
      coordinator.checkins.noteReply("T1", "UKAI", {
        channel: "D1",
        direct: true,
      }),
      coordinator.checkins.noteReply("T1", "UKAI", {
        channel: "D1",
        direct: true,
      }),
    ]);

    const first = await coordinator.checkins.getItem("acme/app#3");
    const second = await coordinator.checkins.getItem("acme/app#4");

    expect(first.actions).toHaveLength(1);
    expect(first.actions[0]?.action).toBe("reply");
    expect(second.actions).toHaveLength(1);
    expect(second.actions[0]?.action).toBe("reply");
  });
});

const getOverflowRecord = async (
  coordinator: Coordinator,
  assignmentId: string,
) => {
  const assignment = await coordinator.getAssignment(assignmentId);
  const last = assignment?.steering?.at(-1);

  if (!last) {
    throw new Error("expected overflow record");
  }

  return last;
};

describe("steer retry bounds and overflow OCC", () => {
  it("audits once at entry across conditional-failure retries", async () => {
    const s = await setup();
    const assignmentId = await s.startSteerable();
    const getUpdateCalls = attachUpdateFailures(s.client, 2);
    const beforeAudits = s.audits.filter((e) => e.operation === "steer").length;

    const outcome = await s.coordinator.steer(assignmentId, {
      id: "m-retry",
      author: "sam",
      body: "use the helper",
    });

    const steerAudits = s.audits.filter((e) => e.operation === "steer");

    expect(outcome).toBe("live");
    expect(getUpdateCalls()).toBe(3);
    expect(steerAudits).toHaveLength(beforeAudits + 1);
  });

  it("throws CoordinatorError(conflict) after MAX_STEER_RETRIES exhausted", async () => {
    const s = await setup();
    const assignmentId = await s.startSteerable();
    const getUpdateCalls = attachUpdateFailures(
      s.client,
      MAX_STEER_RETRIES + 5,
    );

    const caught = await expectConflict(
      s.coordinator.steer(assignmentId, {
        id: "m-exhausted",
        author: "sam",
        body: "never lands",
      }),
    );

    expect(caught.code).toBe("conflict");
    expect(caught.status).toBe(409);
    expect(getUpdateCalls()).toBe(MAX_STEER_RETRIES);
    expect(s.audits.filter((e) => e.operation === "steer")).toHaveLength(1);
  });

  it("serializes concurrent overflow folds via steering[taken-1].#at without clobbering", async () => {
    const s = await setup({ tickMs: 10 });
    const assignmentId = await s.startSteerable();

    expect(await fillToOverflow(s.coordinator, assignmentId)).toBe("queued");

    const { outcomes, reads } = await raceOverflowPair(s, assignmentId, [
      "first",
      "second",
    ]);
    const overflow = await getOverflowRecord(s.coordinator, assignmentId);

    expect(outcomes).toEqual(["queued", "queued"]);
    expect(reads).toBe(3);
    expect(overflow.folded).toHaveLength(3);
    expect(overflow.folded).toEqual(expect.arrayContaining(["x0", "x1", "x2"]));
    expect(overflow.body).toContain("alice: first");
    expect(overflow.body).toContain("bob: second");
  });

  it("serializes same-millisecond concurrent overflow folds without clobbering", async () => {
    const s = await setup({ tickMs: 0 });
    const assignmentId = await s.startSteerable();

    expect(await fillToOverflow(s.coordinator, assignmentId)).toBe("queued");

    const { outcomes, reads } = await raceOverflowPair(s, assignmentId, [
      "same-ms-1",
      "same-ms-2",
    ]);
    const overflow = await getOverflowRecord(s.coordinator, assignmentId);

    expect(outcomes).toEqual(["queued", "queued"]);
    expect(reads).toBe(3);
    expect(overflow.folded).toHaveLength(3);
    expect(overflow.folded).toEqual(expect.arrayContaining(["x0", "x1", "x2"]));
    expect(overflow.body).toContain("alice: same-ms-1");
    expect(overflow.body).toContain("bob: same-ms-2");
  });
});
