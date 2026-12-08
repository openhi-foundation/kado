import { describe, expect, it } from "bun:test";
import {
  authorizeFixtures,
  gateDeployment,
  waitForDeployment,
  type DeploymentView,
} from "../src/qa";
import { RepositorySettings } from "../src/repositories";

const SHA = "abc1234def5678";

describe("QA deployments", () => {
  it("proceeds when the target reports the commit", () => {
    expect(
      gateDeployment(SHA, { state: "success", revision: SHA.slice(0, 7) }),
    ).toEqual({ action: "proceed", revision: "abc1234" });
  });

  it("trusts the revision the target reports over the deployment's sha", () => {
    expect(
      gateDeployment(SHA, { state: "success", sha: SHA, revision: "0000000" }),
    ).toMatchObject({ action: "blocked", version: "outdated" });
  });

  it("waits while queued or in progress", () => {
    for (const state of ["queued", "pending", "in_progress"] as const) {
      expect(gateDeployment(SHA, { state, sha: SHA }).action).toBe("wait");
    }
  });

  it("blocks on a failed, old or unknown deployment", () => {
    expect(gateDeployment(SHA, { state: "failure" })).toMatchObject({
      action: "blocked",
      version: "failed",
    });
    expect(
      gateDeployment(SHA, { state: "success", sha: "1111111" }),
    ).toMatchObject({
      version: "outdated",
    });
    expect(gateDeployment(SHA, { state: "success" })).toMatchObject({
      version: "unknown",
    });
    expect(gateDeployment(SHA, undefined)).toMatchObject({
      version: "unknown",
    });
  });

  it("retries a pending deployment within a bound and records the tested revision", async () => {
    const states: Array<DeploymentView> = [
      { state: "in_progress", sha: SHA },
      { state: "in_progress", sha: SHA },
      { state: "success", sha: SHA, revision: SHA },
    ];
    let t = 0;
    const gate = await waitForDeployment(SHA, async () => states.shift(), {
      timeoutMs: 600_000,
      intervalMs: 60_000,
      sleep: async (ms) => void (t += ms),
      now: () => t,
    });
    expect(gate).toEqual({ action: "proceed", revision: "abc1234", looks: 3 });
  });

  it("gives up after the bound, as a blocker and not a failure", async () => {
    let t = 0;
    let looks = 0;
    const gate = await waitForDeployment(
      SHA,
      async () => {
        looks++;
        return { state: "in_progress", sha: SHA };
      },
      {
        timeoutMs: 300_000,
        intervalMs: 60_000,
        sleep: async (ms) => void (t += ms),
        now: () => t,
      },
    );
    expect(gate.action).toBe("timeout");
    expect(looks).toBeLessThanOrEqual(6);
  });
});

describe("QA fixtures", () => {
  const config = { origins: ["https://dev.example.com"] };

  it("allows writes only at a configured origin", () => {
    expect(
      authorizeFixtures({ origin: "https://dev.example.com/" }, config),
    ).toEqual({ allowed: true });
    expect(
      authorizeFixtures({ origin: "https://staging.example.com" }, config),
    ).toMatchObject({ allowed: false });
  });

  it("allows nothing without configuration", () => {
    expect(
      authorizeFixtures({ origin: "https://dev.example.com" }, undefined),
    ).toMatchObject({ allowed: false });
    expect(
      authorizeFixtures({ origin: "https://dev.example.com" }, {}),
    ).toMatchObject({ allowed: false });
  });

  it("never seeds production, even when listed", () => {
    expect(
      authorizeFixtures(
        { origin: "https://app.example.com", environment: "production" },
        { origins: ["https://app.example.com"] },
      ),
    ).toMatchObject({ allowed: false });
  });
});

describe("QA fixture origins in settings", () => {
  const parse = (qa: object) =>
    RepositorySettings.safeParse({ qa: { origins: [], ...qa } });

  it("accepts an origin the run can reach", () => {
    expect(
      parse({
        origins: ["https://dev.example.com"],
        fixtureOrigins: ["https://dev.example.com"],
      }).success,
    ).toBe(true);
    expect(
      parse({
        targets: [
          { name: "api", kind: "api", origin: "https://api-dev.example.com" },
        ],
        fixtureOrigins: ["https://api-dev.example.com"],
      }).success,
    ).toBe(true);
  });

  it("refuses one the run can't reach", () => {
    expect(
      parse({
        origins: ["https://dev.example.com"],
        fixtureOrigins: ["https://other.example.com"],
      }).success,
    ).toBe(false);
  });

  it("refuses a production-looking one", () => {
    expect(
      parse({
        origins: ["https://prod.example.com"],
        fixtureOrigins: ["https://prod.example.com"],
      }).success,
    ).toBe(false);
  });
});
