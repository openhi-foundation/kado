import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaimRequest, PoolSettings, PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  AssistantToolHost,
  type AssistantContext,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type SlackApi,
  type Tool,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const setup = async () => {
  const tableName = `kado-converse-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let now = Date.parse("2026-10-28T12:00:00.000Z");
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    now: () => new Date(now),
  });
  const enroll = async (name: string, kind?: "cloud") => {
    const { code } = await coordinator.createGrant();
    const { token } = await coordinator.enroll({
      grant: code,
      machineName: name,
      platform: "linux",
      ...(kind ? { kind } : {}),
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    return { worker: await coordinator.authenticateWorker(token), token };
  };
  const turn = (id: string, owner = "acme") =>
    coordinator.createTask({
      kind: "converse",
      source: {
        kind: "slack",
        deliveryId: id,
        context: {
          team: "T1",
          channel: "C1",
          threadTs: "1.1",
          slackUser: "U1",
          userName: "alice",
        },
      },
      title: "hi",
      instructions: "answer",
      repository: `${owner}/_conversation`,
      tier: "small",
    });
  return {
    coordinator,
    enroll,
    turn,
    tick: (ms: number) => (now += ms),
  };
};

const claimRequest = (extra: Record<string, unknown> = {}) =>
  ClaimRequest.parse({
    profiles: [{ id: "claude", agent: "claude" }],
    ...extra,
  });

describe("conversation turns", () => {
  it("go to laptops that answer the organization's conversations, never to others", async () => {
    const { coordinator, enroll, turn } = await setup();
    await turn("t1");
    const plain = await enroll("plain");
    expect(
      (
        await coordinator.claim(
          plain.worker,
          claimRequest({ repositories: ["acme/app"] }),
        )
      ).assignment,
    ).toBeNull();
    const other = await enroll("other");
    expect(
      (
        await coordinator.claim(
          other.worker,
          claimRequest({ conversationsFor: ["widgets"] }),
        )
      ).assignment,
    ).toBeNull();
    const answering = await enroll("answering");
    const claimed = await coordinator.claim(
      answering.worker,
      claimRequest({ conversationsFor: ["ACME"] }),
    );
    expect(claimed.assignment).toMatchObject({
      kind: "converse",
      tier: "small",
    });
    expect(claimed.notesToken).toBeDefined();
  });

  it("find a workspace's runtime: a pool first, then a laptop seen lately", async () => {
    const { coordinator, enroll, tick } = await setup();
    expect(await coordinator.runtimeFor(["acme"])).toBeUndefined();

    const laptop = await enroll("laptop");
    await coordinator.claim(
      laptop.worker,
      claimRequest({ conversationsFor: ["acme"] }),
    );
    expect(await coordinator.runtimeFor(["widgets", "acme"])).toEqual({
      kind: "laptop",
      owner: "acme",
    });
    tick(6 * 60_000);
    expect(await coordinator.runtimeFor(["acme"])).toBeUndefined();

    await coordinator.pools.put(
      "acme",
      PoolSettings.parse({ mode: "on-demand" }),
    );
    await coordinator.pools.assignOwner("acme", "acme");
    expect(await coordinator.runtimeFor(["acme"])).toEqual({
      kind: "pool",
      owner: "acme",
    });
  });

  it("use Kado's tools with their run's token, and only while it runs", async () => {
    const { coordinator, enroll, turn } = await setup();
    await coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
    const used: Array<{
      input: unknown;
      owners: ReadonlyArray<string>;
      login?: string;
    }> = [];
    const tools: Array<Tool> = [
      {
        spec: {
          name: "list_boards",
          description: "boards",
          inputSchema: { type: "object" },
        },
        run: async (input, context) => {
          used.push({ input, owners: context.owners, login: context.login });
          return [{ board: "acme/1" }];
        },
      },
    ];
    const host = new AssistantToolHost(
      tools,
      coordinator,
      {
        get: async () => ({
          team: "T1",
          botToken: "x",
          botUserId: "B",
          installedAt: "now",
        }),
        put: async () => undefined,
      },
      {} as SlackApi,
    );
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      assistantTools: host,
    });
    const call = (token: string, tool = "list_boards") =>
      router.handle({
        method: "POST",
        path: `/v1/assistant/tools/${tool}`,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ org: "acme" }),
      });

    await turn("t1");
    const { worker } = await enroll("laptop");
    const claimed = await coordinator.claim(
      worker,
      claimRequest({ conversationsFor: ["acme"] }),
    );
    const token = claimed.notesToken!;
    expect(await call(token)).toEqual({
      status: 200,
      body: { result: [{ board: "acme/1" }] },
    });
    expect(used).toEqual([
      { input: { org: "acme" }, owners: ["acme"], login: undefined },
    ]);
    expect((await call(token, "nope")).status).toBe(404);
    expect((await call("kno_bad.bad.bad")).status).toBe(401);

    // Once the run ends, its token is dead.
    await coordinator.requestCancel(claimed.assignment!.assignmentId);
    await coordinator
      .start(worker, claimed.assignment!.assignmentId, claimed.lease!)
      .catch(() => undefined);
    await coordinator
      .reportResult(worker, claimed.assignment!.assignmentId, {
        ...claimed.lease!,
        outcome: { kind: "no_changes", summary: "hi" },
        provenance: {
          agent: "claude",
          workerId: worker.workerId,
          workerVersion: "0.1.0",
        },
      })
      .catch(() => undefined);
    const after = await call(token);
    expect([401]).toContain(after.status);
  });

  it("let a code run use GitHub tools as whoever asked, and nothing else", async () => {
    const { coordinator, enroll } = await setup();
    await coordinator.putSlackWorkspace("T1", { owners: ["acme", "other"] });
    await coordinator.linkOrg("acme", "T1", "alice");
    const seen: Array<{ owners: ReadonlyArray<string>; login?: string }> = [];
    const tool = (name: string) => ({
      spec: { name, description: name, inputSchema: { type: "object" } },
      run: async (_i: Record<string, unknown>, c: AssistantContext) => {
        seen.push({ owners: c.owners, login: c.login });
        return { ok: name };
      },
    });
    const host = new AssistantToolHost(
      [tool("create_issue"), tool("figma"), tool("propose_board_settings")],
      coordinator,
      { get: async () => undefined, put: async () => undefined },
      {} as SlackApi,
    );
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      assistantTools: host,
    });
    await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "code-1",
        context: { owner: "acme", repo: "app", requestedBy: "alice" },
      },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "acme/app",
    });
    const { worker } = await enroll("laptop");
    const claimed = await coordinator.claim(
      worker,
      claimRequest({ repositories: ["acme/app"] }),
    );
    const call = (name: string) =>
      router.handle({
        method: "POST",
        path: `/v1/assistant/tools/${name}`,
        headers: { authorization: `Bearer ${claimed.notesToken!}` },
        body: "{}",
      });
    expect(await call("create_issue")).toEqual({
      status: 200,
      body: { result: { ok: "create_issue" } },
    });
    expect(seen).toEqual([{ owners: ["acme", "other"], login: "alice" }]);
    // Reading the design it builds from.
    expect((await call("figma")).status).toBe(200);
    expect(
      (await call("propose_board_settings")).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("give a check-in's tools its board and run, and open its thread once", async () => {
    const { coordinator, enroll } = await setup();
    await coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
    const seen: Array<{ checkin?: string; assignmentId?: string }> = [];
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const host = new AssistantToolHost(
      [
        {
          spec: { name: "say", description: "", inputSchema: {} },
          run: async (input, context) => {
            seen.push({
              checkin: context.checkin,
              assignmentId: context.assignmentId,
            });
            await context.post(String(input.text));
            return {};
          },
        },
      ],
      coordinator,
      {
        get: async () => ({
          team: "T1",
          botToken: "x",
          botUserId: "B",
          installedAt: "now",
        }),
        put: async () => undefined,
      },
      {
        call: async (
          method: string,
          _t: unknown,
          args: Record<string, unknown>,
        ) => {
          calls.push({ method, args });
          return { ts: `7.${calls.length}` };
        },
      } as unknown as SlackApi,
    );
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      assistantTools: host,
    });
    await coordinator.createTask({
      kind: "converse",
      source: {
        kind: "slack",
        deliveryId: "checkin:acme/1@slot",
        context: {
          team: "T1",
          channel: "C9",
          threadTs: "checkin",
          slackUser: "kado",
          owner: "acme",
          repo: "_conversation",
          checkin: "acme/1",
        },
      },
      title: "Check-in on acme/1",
      instructions: "check in",
      repository: "acme/_conversation",
    });
    const { worker } = await enroll("laptop");
    const claimed = await coordinator.claim(
      worker,
      claimRequest({ conversationsFor: ["acme"] }),
    );
    const say = (text: string) =>
      router.handle({
        method: "POST",
        path: "/v1/assistant/tools/say",
        headers: { authorization: `Bearer ${claimed.notesToken!}` },
        body: JSON.stringify({ text }),
      });
    await say("Proposing a move.");
    await say("And another.");
    expect(seen[0]).toEqual({
      checkin: "acme/1",
      assignmentId: claimed.assignment!.assignmentId,
    });
    // One top-level post opens the thread; both land in it.
    expect(calls.map((c) => [c.method, c.args.thread_ts])).toEqual([
      ["chat.postMessage", undefined],
      ["chat.postMessage", "7.1"],
      ["chat.postMessage", "7.1"],
    ]);
    expect(calls[0].args.text).toBe("_Checking in on acme/1…_");
  });

  it("refuse tools for runs that aren't conversations", async () => {
    const { coordinator, enroll } = await setup();
    await coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
    const host = new AssistantToolHost(
      [
        {
          spec: { name: "list_boards", description: "", inputSchema: {} },
          run: async () => ({}),
        },
      ],
      coordinator,
      { get: async () => undefined, put: async () => undefined },
      {} as SlackApi,
    );
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      assistantTools: host,
    });
    await coordinator.createTask({
      source: { kind: "operator", deliveryId: "code" },
      title: "Fix",
      instructions: "x",
      repository: "acme/app",
    });
    const { worker } = await enroll("laptop");
    const claimed = await coordinator.claim(
      worker,
      claimRequest({ repositories: ["acme/app"] }),
    );
    const response = await router.handle({
      method: "POST",
      path: "/v1/assistant/tools/list_boards",
      headers: { authorization: `Bearer ${claimed.notesToken!}` },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });
});
