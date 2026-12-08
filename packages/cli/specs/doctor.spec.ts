import { chmod, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry, FakeAgent } from "@kado/agents";
import { writeWorkerConfig } from "@kado/worker";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readInstallation, runDoctor, writeInstallation } from "../src";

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
});
