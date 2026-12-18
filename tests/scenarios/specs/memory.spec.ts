import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdapterRegistry,
  type AgentAdapter,
  type RunContext,
} from "@kado/agents";
import {
  compactionTask,
  Coordinator,
  createDocumentClient,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  OrgMemory,
  RECENT_NOTES,
  type DynamoDbLocal,
} from "@kado/coordinator";
import { PROTOCOL_VERSION } from "@kado/protocol";
import { CoordinatorClient, Worker, WORKER_VERSION } from "@kado/worker";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { makeRepo, sharedDynamo, startStack, type Stack } from "../src";

/**
 * Organization notes from a worker's side: an agent reads them through the
 * lookup its lease comes with, and a cloud worker writes digests.
 */

let dynamo: DynamoDbLocal;
let stack: Stack;

beforeAll(async () => {
  dynamo = await sharedDynamo();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

afterEach(async () => {
  await stack?.stop();
});

/** An agent that asks for its notes, or writes a digest when compacting. */
class NotesAgent implements AgentAdapter {
  public readonly id = "notes";
  public readonly capabilities = {
    coding: true,
    resume: false,
    inputRequests: false,
    cancellation: true,
  };
  public seen: Array<{ env?: Record<string, string>; answer?: unknown }> = [];

  public constructor(private readonly digest: string) {}

  public async discover() {
    return { installed: true, version: "1" };
  }

  public validateConfig() {
    return { ok: true, problems: [] };
  }

  public async run(context: RunContext) {
    if (context.assignment.kind === "compact") {
      return {
        status: "completed" as const,
        summary: `Digest:\n${this.digest}`,
      };
    }
    const env = context.env;
    const response = await fetch(new URL("/v1/notes", env!.KADO_URL), {
      headers: { authorization: `Bearer ${env!.KADO_NOTES_TOKEN}` },
    });
    this.seen.push({ env, answer: await response.json() });
    return { status: "completed" as const, summary: "Read my notes." };
  }
}

const startWorker = async (
  agent: AgentAdapter,
  kind: "laptop" | "cloud",
  repositories: Record<string, { path: string }> = {},
) => {
  const grant = await stack.admin<{ code: string }>(
    "POST",
    "/v1/admin/grants",
    {},
  );
  const enrolled = await CoordinatorClient.enroll(stack.coordinator.url, {
    grant: grant.body.code,
    machineName: kind,
    platform: process.platform,
    kind,
    versions: {
      protocol: PROTOCOL_VERSION,
      worker: WORKER_VERSION,
      adapters: {},
    },
  });
  const home = await mkdtemp(join(tmpdir(), "kado-notes-"));
  return {
    home,
    worker: new Worker({
      config: {
        coordinatorUrl: stack.coordinator.url,
        workerId: enrolled.workerId,
        token: enrolled.token,
        machineName: kind,
        kind,
        repositories,
      },
      home,
      registry: new AdapterRegistry([agent]),
      notesCommand: ["/bin/echo"],
    }),
  };
};

const tableOf = () => {
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  return {
    client,
    memory: new OrgMemory(client, stack.tableName),
  };
};

describe("organization notes on a worker", () => {
  it("lets the agent read its organization's notes while it works", async () => {
    stack = await startStack(dynamo);
    const added = await stack.admin("POST", "/v1/admin/orgs/acme/notes", {
      kind: "person",
      subject: "sam",
      repository: "app",
      text: "owns the API",
    });
    expect(added.status).toBe(200);

    const repo = await makeRepo();
    const agent = new NotesAgent("");
    const { worker, home } = await startWorker(agent, "laptop", {
      "acme/app": { path: repo.dir },
    });
    await stack.queueTask("lookup-1", {}, { repository: "acme/app" });
    expect(await worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });

    const [{ env, answer }] = agent.seen;
    expect(env?.KADO_NOTES_TOKEN).toStartWith("kno_");
    expect(env?.PATH).toStartWith(join(home, "bin"));
    expect(existsSync(join(home, "bin", "kado-notes"))).toBe(true);
    expect(answer).toEqual({
      owner: "acme",
      notes: [expect.objectContaining({ line: "@sam: owns the API" })],
    });

    // The lease is over, and the token with it.
    const after = await fetch(new URL("/v1/notes", stack.coordinator.url), {
      headers: { authorization: `Bearer ${env!.KADO_NOTES_TOKEN}` },
    });
    expect(after.status).toBe(401);
  });
});

describe("compaction on a cloud worker", () => {
  it("stores the digest the agent wrote, after Kado's checks", async () => {
    stack = await startStack(dynamo);
    const { client, memory } = tableOf();
    for (let i = 0; i < RECENT_NOTES + 2; i++) {
      await memory.learn("acme", {
        kind: "person",
        role: "helper",
        repository: "app",
        subject: `dev${i}`,
        ref: `acme/app#${i}`,
      });
      await new Promise((wake) => {
        setTimeout(wake, 5);
      });
    }
    const [due] = await memory.compactions();
    const coordinator = new Coordinator({
      client,
      tableName: stack.tableName,
      artifacts: new FileArtifactStore(stack.dataDir),
    });
    await coordinator.createTask(compactionTask(due, "2026-10-27"));

    const agent = new NotesAgent("@dev0 and @dev1 helped early on.");
    const { worker } = await startWorker(agent, "cloud");
    expect(await worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });
    // The local coordinator dispatches the outbox just after it answers.
    for (let i = 0; i < 50; i++) {
      if ((await memory.view("acme", "app")).digest) break;
      await new Promise((wake) => {
        setTimeout(wake, 50);
      });
    }
    expect((await memory.view("acme", "app")).digest?.text).toBe(
      "@dev0 and @dev1 helped early on.",
    );
  });
});
