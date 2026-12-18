import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckoutProvider, DynamoDbLocal } from "@kado/coordinator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  crashAt,
  enrollWorker,
  sharedDynamo,
  SimulatedCrash,
  sleep,
  startStack,
  type Stack,
} from "../src";

/**
 * A cloud worker's container can be replaced at any time. Its journal and
 * upload files live in a durable state directory; its clones and worktrees
 * do not. A replacement must finish or cleanly hand back what was started,
 * and a drain must hand back unfinished work at once, keeping what the agent
 * had done so far.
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

const makeRemote = async () => {
  const work = await mkdtemp(join(tmpdir(), "kado-remote-work-"));
  const bare = await mkdtemp(join(tmpdir(), "kado-remote-"));
  const git = (cwd: string, ...args: Array<string>) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(work, "init", "-q", "-b", "main");
  await writeFile(join(work, "README.md"), "remote\n");
  git(work, "add", ".");
  git(
    work,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    "init",
  );
  git(bare, "init", "-q", "--bare");
  git(work, "push", "-q", bare, "main");
  return bare;
};

const cloudStack = async () => {
  const bare = await makeRemote();
  const checkout: CheckoutProvider = {
    checkout: async () => ({
      url: `file://${bare}`,
      token: "t",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
  };
  stack = await startStack(dynamo, { checkout });
};

type Described = {
  assignment: { state: string; reason?: string };
  attempts: Array<{
    attemptId: string;
    workerId: string;
    headSha?: string;
    abandonedAt?: string;
    finishedAt?: string;
    partialChangesRef?: string;
  }>;
  events: Array<{ eventType: string }>;
};

const describeAssignment = async (id: string) =>
  (await stack.admin<Described>("GET", `/v1/admin/assignments/${id}`)).body;

describe("container replacement", () => {
  it("uploads a result the old container finished but never reported", async () => {
    await cloudStack();
    const stateDir = await mkdtemp(join(tmpdir(), "kado-efs-"));
    const old = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
      stateDir,
      afterStep: crashAt("result_ready"),
    });
    const { assignmentId } = await stack.queueTask(
      "replace-late",
      { writeFiles: { "a.txt": "a" } },
      { repository: "acme/app" },
    );
    await expect(old.worker.runOnce()).rejects.toBeInstanceOf(SimulatedCrash);

    const replacement = await old.replace();
    expect(existsSync(old.home)).toBe(false);
    expect(existsSync(join(replacement.home, "repos"))).toBe(false);
    expect(await replacement.worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "accepted" },
    ]);
    const { assignment, attempts } = await describeAssignment(assignmentId);
    expect(assignment.state).toBe("succeeded");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].workerId).toBe(old.config.workerId);
    expect(attempts[0].headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(await replacement.worker.reconcilePending()).toEqual([]);
  });

  it("hands back work the old container did not finish, and the replacement redoes it", async () => {
    await cloudStack();
    const stateDir = await mkdtemp(join(tmpdir(), "kado-efs-"));
    const old = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
      stateDir,
      afterStep: crashAt("agent_finished"),
    });
    const { assignmentId } = await stack.queueTask(
      "replace-early",
      { writeFiles: { "b.txt": "b" } },
      { repository: "acme/app" },
    );
    await expect(old.worker.runOnce()).rejects.toBeInstanceOf(SimulatedCrash);

    const replacement = await old.replace();
    expect(await replacement.worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "requeued" },
    ]);
    expect(await replacement.worker.runOnce()).toMatchObject({
      assignmentId,
      state: "succeeded",
    });
    const { attempts } = await describeAssignment(assignmentId);
    expect(attempts.filter((a) => a.abandonedAt)).toHaveLength(1);
    expect(attempts.filter((a) => a.finishedAt)).toHaveLength(1);
  });

  it("recovers the second attempt after a retry crashes too", async () => {
    await cloudStack();
    const stateDir = await mkdtemp(join(tmpdir(), "kado-efs-"));
    const first = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
      stateDir,
      afterStep: crashAt("agent_finished"),
    });
    const { assignmentId } = await stack.queueTask(
      "twice",
      { writeFiles: { "t.txt": "t" } },
      { repository: "acme/app" },
    );
    await expect(first.worker.runOnce()).rejects.toBeInstanceOf(SimulatedCrash);

    // The replacement hands back attempt A, takes the work again as attempt
    // B, and is killed too.
    const second = await first.replace(crashAt("agent_finished"));
    expect(await second.worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "requeued" },
    ]);
    await expect(second.worker.runOnce()).rejects.toBeInstanceOf(
      SimulatedCrash,
    );

    const third = await second.replace();
    expect(await third.worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "requeued" },
    ]);
    expect(await third.worker.reconcilePending()).toEqual([]);
    const { assignment, attempts } = await describeAssignment(assignmentId);
    expect(assignment.state).toBe("queued");
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.abandonedAt)).toBe(true);
  });
});

describe("drain", () => {
  it("hands back a run that cannot finish in time and keeps its work in progress", async () => {
    await cloudStack();
    const cloud = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
    });
    const { assignmentId } = await stack.queueTask(
      "slow",
      { writeFiles: { "half.txt": "half done\n" }, delayMs: 30_000 },
      { repository: "acme/app" },
    );
    const running = cloud.worker.runOnce();
    await sleep(500);
    await cloud.worker.drain(200);
    // Drain resolves only once the handoff is complete.
    expect((await describeAssignment(assignmentId)).assignment.state).toBe(
      "queued",
    );
    expect(await running).toEqual({
      kind: "reconciled",
      assignmentId,
      decision: "requeued",
    });

    const { attempts } = await describeAssignment(assignmentId);
    expect(attempts[0].abandonedAt).toBeDefined();
    const saved = z
      .object({
        message: z.string(),
        files: z.array(
          z.object({ path: z.string(), contentBase64: z.string() }),
        ),
      })
      .parse(JSON.parse(readFileSync(attempts[0].partialChangesRef!, "utf8")));
    expect(saved.message).toContain("Work in progress");
    expect(
      saved.files.map((f) => [
        f.path,
        Buffer.from(f.contentBase64, "base64").toString(),
      ]),
    ).toEqual([["half.txt", "half done\n"]]);
  });

  it("hands back a claim that arrives after shutdown began, without starting it", async () => {
    await cloudStack();
    const cloud = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
    });
    const { assignmentId } = await stack.queueTask(
      "late-claim",
      { writeFiles: { "x.txt": "x" } },
      { repository: "acme/app" },
    );
    const running = cloud.worker.runOnce();
    // SIGTERM while the claim request is still in flight.
    await cloud.worker.drain(10_000);
    expect((await describeAssignment(assignmentId)).assignment.state).toBe(
      "queued",
    );
    expect(await running).toEqual({
      kind: "reconciled",
      assignmentId,
      decision: "requeued",
    });
    const { events, attempts } = await describeAssignment(assignmentId);
    expect(events).toEqual([]);
    expect(attempts[0].abandonedAt).toBeDefined();
    expect(existsSync(join(cloud.home, "worktrees"))).toBe(false);
  });

  it("lets a run that finishes within the window report normally", async () => {
    await cloudStack();
    const cloud = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
    });
    const { assignmentId } = await stack.queueTask(
      "quick",
      { delayMs: 300, writeFiles: { "c.txt": "c" } },
      { repository: "acme/app" },
    );
    const running = cloud.worker.runOnce();
    await sleep(100);
    await cloud.worker.drain(10_000);
    expect(await running).toMatchObject({
      kind: "finished",
      assignmentId,
      state: "succeeded",
    });
  });
});

describe("on-demand pools", () => {
  it("finishes queued work, then stops on its own once idle", async () => {
    await cloudStack();
    const cloud = await enrollWorker(stack, {
      name: "pool-1",
      kind: "cloud",
      idleExitMs: 1000,
    });
    const { assignmentId } = await stack.queueTask(
      "burst",
      { writeFiles: { "b.txt": "b" } },
      { repository: "acme/app" },
    );
    const started = Date.now();
    await cloud.worker.run();
    expect((await describeAssignment(assignmentId)).assignment.state).toBe(
      "succeeded",
    );
    // It waited out the idle window after the work, and not much longer.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);
});

describe("checks", () => {
  it("reports changes without a separate validation step", async () => {
    await cloudStack();
    const cloud = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
    });
    const { assignmentId } = await stack.queueTask(
      "unchecked",
      { writeFiles: { "d.txt": "d" } },
      { repository: "acme/app" },
    );
    expect(await cloud.worker.runOnce()).toMatchObject({ state: "succeeded" });
    const { assignment } = await describeAssignment(assignmentId);
    expect(assignment.reason).toBe("changes produced");
  });
});
