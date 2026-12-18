import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@kado/protocol";
import { writeWorkerConfig } from "@kado/worker";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  runWorkerCheck,
  writePendingJoin,
  writeSession,
  writeWorkerEnv,
  type ContainerCheck,
} from "../src";

const readyContainer = async (): Promise<ContainerCheck> => ({
  runtime: "docker",
  status: { available: true, runtime: "docker", version: "28.1.1" },
  image: "kado-worker:local",
  imagePresent: true,
  hints: [],
});

describe("kado worker check", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "kado-worker-check-"));
    process.env.KADO_HOME = home;
  });

  afterEach(async () => {
    delete process.env.KADO_HOME;
    await rm(home, { recursive: true, force: true });
  });

  it("fails on an unenrolled host that never signed in or ran worker setup", async () => {
    const checks = await runWorkerCheck({
      checkContainer: readyContainer,
      inspectImage: async () => true,
      env: {},
    });
    expect(checks.find((c) => c.name === "sign-in")?.ok).toBe(false);
    expect(checks.find((c) => c.name === "worker enrollment")?.ok).toBe(false);
    expect(checks.find((c) => c.name === "model access")?.warn).toBe(true);
    expect(checks.some((c) => !c.ok)).toBe(true);
  });

  it("keeps pending join.json read-only (never calls /v1/me/join-requests) and passes once enrolled and healthy", async () => {
    let joinRequestHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/v1/me/join-requests/")) {
          joinRequestHits++;
          return new Response("should not be called", { status: 500 });
        }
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
      const url = `http://127.0.0.1:${server.port}`;
      await writeSession(
        {
          url,
          token: "kus_test.session",
          login: "bob",
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
        home,
      );
      await writePendingJoin(
        {
          requestId: "jrq_1",
          pool: "initech",
          config: {
            coordinatorUrl: url,
            machineName: "laptop",
            repositories: {},
            container: {
              image: "ghcr.io/openhi-foundation/kado-worker:latest",
              egress: {
                image: "ghcr.io/openhi-foundation/kado-egress:latest",
                enforce: true,
              },
            },
            claudeLogin: true,
          },
        },
        home,
      );

      let seenWorkerImage: string | undefined;
      const pendingChecks = await runWorkerCheck({
        checkContainer: async (opts) => {
          seenWorkerImage = opts?.image;
          return readyContainer();
        },
        inspectImage: async () => true,
        env: {},
      });
      expect(joinRequestHits).toBe(0);
      expect(seenWorkerImage).toBe(
        "ghcr.io/openhi-foundation/kado-worker:latest",
      );
      expect(pendingChecks.find((c) => c.name === "coordinator")?.ok).toBe(
        true,
      );
      expect(
        pendingChecks.find((c) => c.name === "egress image")?.detail,
      ).toContain("ghcr.io/openhi-foundation/kado-egress:latest");
      expect(
        pendingChecks.find((c) => c.name === "model access")?.detail,
      ).toContain("claude-login");
      expect(
        pendingChecks.find((c) => c.name === "worker enrollment")?.ok,
      ).toBe(false);
      expect(
        pendingChecks.find((c) => c.name === "worker enrollment")?.detail,
      ).toContain("run kado worker start to wait for approval and enroll");

      await writeWorkerConfig({
        coordinatorUrl: url,
        workerId: "wrk_1",
        token: "kwt_wrk_1.super-secret-value",
        machineName: "laptop",
        repositories: {},
        container: { egress: { enforce: true } },
      });
      await writeWorkerEnv({ ANTHROPIC_API_KEY: "sk-ant-secret-value" }, home);

      // Default unset worker/egress images also accept published GHCR images.
      const healthyWithPublished = await runWorkerCheck({
        checkContainer: async (opts) => ({
          runtime: "docker",
          status: { available: true, runtime: "docker", version: "28.1.1" },
          image: opts?.fallbackImage ?? "kado-worker:local",
          imagePresent: Boolean(opts?.fallbackImage),
          hints: [],
        }),
        inspectImage: async (_bin, img) =>
          img === "ghcr.io/openhi-foundation/kado-egress:latest",
        env: {},
      });
      expect(healthyWithPublished.every((c) => c.ok)).toBe(true);
      expect(
        healthyWithPublished.find((c) => c.name === "worker image")?.detail,
      ).toBe("ghcr.io/openhi-foundation/kado-worker:latest");
      expect(
        healthyWithPublished.find((c) => c.name === "egress image")?.detail,
      ).toContain("ghcr.io/openhi-foundation/kado-egress:latest");

      const healthy = await runWorkerCheck({
        checkContainer: readyContainer,
        inspectImage: async () => true,
        env: {},
      });
      expect(healthy.every((c) => c.ok)).toBe(true);
      expect(healthy.find((c) => c.name === "model access")?.detail).toContain(
        "worker.env: ANTHROPIC_API_KEY",
      );
      expect(JSON.stringify(healthy)).not.toContain("super-secret-value");
      expect(JSON.stringify(healthy)).not.toContain("sk-ant-secret-value");

      const missingEnforcedEgress = await runWorkerCheck({
        checkContainer: readyContainer,
        inspectImage: async () => false,
        env: {},
      });
      expect(
        missingEnforcedEgress.find((c) => c.name === "egress image")?.ok,
      ).toBe(false);

      await chmod(join(home, "worker.env"), 0o644);
      const looseEnv = await runWorkerCheck({
        checkContainer: readyContainer,
        inspectImage: async () => true,
        env: {},
      });
      expect(looseEnv.find((c) => c.name === "model access")?.ok).toBe(false);
      expect(looseEnv.find((c) => c.name === "model access")?.detail).toContain(
        "chmod 600",
      );

      await chmod(join(home, "worker.env"), 0o600);
      await writeWorkerConfig({
        coordinatorUrl: url,
        workerId: "wrk_1",
        token: "kwt_wrk_1.super-secret-value",
        machineName: "laptop",
        repositories: {},
        container: false,
      });
      const containersOff = await runWorkerCheck({
        checkContainer: readyContainer,
        inspectImage: async () => true,
        env: {},
      });
      expect(containersOff.find((c) => c.name === "containers on")?.ok).toBe(
        false,
      );
    } finally {
      void server.stop(true);
    }
  });
});
