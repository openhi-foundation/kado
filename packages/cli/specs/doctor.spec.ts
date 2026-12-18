import { chmod, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry, FakeAgent } from "@kado/agents";
import { PROTOCOL_VERSION } from "@kado/protocol";
import { writeWorkerConfig } from "@kado/worker";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  readInstallation,
  runDoctor,
  writeInstallation,
  writePendingJoin,
} from "../src";

describe("cli", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "kado-cli-"));
    process.env.KADO_HOME = home;
  });

  afterEach(() => {
    delete process.env.KADO_HOME;
  });

  it("writes credentials files readable by their owner only", async () => {
    const path = await writeInstallation({ name: "local", adminToken: "x" });
    expect((await stat(path)).mode % 0o1000).toBe(0o600);
    expect(await readInstallation()).toEqual({
      name: "local",
      adminToken: "x",
    });
  });

  it("reports an unenrolled computer and never prints the worker token", async () => {
    let checks = await runDoctor(new AdapterRegistry([new FakeAgent()]));
    expect(checks.find((c) => c.name === "worker enrollment")?.ok).toBe(false);
    expect(checks.find((c) => c.name === "agent fake")?.ok).toBe(true);

    await writeWorkerConfig({
      coordinatorUrl: "http://127.0.0.1:1",
      workerId: "wrk_1",
      token: "kwt_wrk_1.super-secret-value",
      machineName: "laptop",
      repositories: {},
    });
    checks = await runDoctor(new AdapterRegistry([new FakeAgent()]));
    expect(checks.find((c) => c.name === "worker enrollment")?.ok).toBe(true);
    expect(checks.find((c) => c.name === "coordinator")?.ok).toBe(false);
    expect(JSON.stringify(checks)).not.toContain("super-secret-value");
  });

  it("flags a worker file others can read", async () => {
    await writeWorkerConfig({
      coordinatorUrl: "http://127.0.0.1:1",
      workerId: "wrk_1",
      token: "kwt_wrk_1.s",
      machineName: "laptop",
      repositories: {},
    });
    await chmod(join(home, "worker.json"), 0o644);
    const checks = await runDoctor(new AdapterRegistry([new FakeAgent()]));
    expect(
      checks.find((c) => c.name === "worker enrollment")?.detail,
    ).toContain("chmod 600");
  });

  it("passes on a worker-only machine without installation.json and skips node check in compiled binary mode", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/v1/health") {
          return Response.json({
            ok: true,
            protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
            coordinatorVersion: "0.2.2",
          });
        }
        if (path === "/v1/whoami") {
          return Response.json({ workerId: "wrk_1", machineName: "laptop" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      await writeWorkerConfig({
        coordinatorUrl: `http://127.0.0.1:${server.port}`,
        workerId: "wrk_1",
        token: "kwt_wrk_1.s",
        machineName: "laptop",
        repositories: {},
      });
      const checks = await runDoctor(new AdapterRegistry([new FakeAgent()]), {
        compiled: true,
      });
      expect(checks.every((c) => c.ok)).toBe(true);
      expect(checks.find((c) => c.name === "node")?.detail).toContain(
        "standalone binary",
      );
      expect(checks.find((c) => c.name === "installation")?.ok).toBe(true);
    } finally {
      void server.stop(true);
    }
  });

  it("treats pending join.json as valid worker-only state in doctor", async () => {
    await writePendingJoin(
      {
        requestId: "jrq_1",
        pool: "initech",
        config: {
          coordinatorUrl: "http://127.0.0.1:1",
          machineName: "laptop",
          repositories: {},
        },
      },
      home,
    );
    const checks = await runDoctor(new AdapterRegistry([new FakeAgent()]), {
      compiled: true,
    });
    expect(checks.find((c) => c.name === "installation")?.ok).toBe(true);
    expect(checks.find((c) => c.name === "worker enrollment")?.ok).toBe(true);
  });

  it("treats uninstalled host agents as ok when running in container mode (enrolled or pending)", async () => {
    class MissingAgent extends FakeAgent {
      public override async discover() {
        return { installed: false, detail: "not installed" };
      }
    }
    const missingAdapter = new MissingAgent();

    await writePendingJoin(
      {
        requestId: "jrq_1",
        pool: "initech",
        config: {
          coordinatorUrl: "http://127.0.0.1:1",
          machineName: "laptop",
          repositories: {},
        },
      },
      home,
    );
    const pendingChecks = await runDoctor(
      new AdapterRegistry([missingAdapter]),
      { compiled: true },
    );
    const pendingAgent = pendingChecks.find((c) => c.name === "agent fake");
    expect(pendingAgent?.ok).toBe(true);
    expect(pendingAgent?.detail).toContain("runs inside worker container");

    await writeWorkerConfig({
      coordinatorUrl: "http://127.0.0.1:1",
      workerId: "wrk_1",
      token: "kwt_wrk_1.s",
      machineName: "laptop",
      repositories: {},
    });
    const enrolledChecks = await runDoctor(
      new AdapterRegistry([missingAdapter]),
      { compiled: true },
    );
    const enrolledAgent = enrolledChecks.find((c) => c.name === "agent fake");
    expect(enrolledAgent?.ok).toBe(true);
    expect(enrolledAgent?.detail).toContain("runs inside worker container");
  });
});
