import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckoutProvider, DynamoDbLocal } from "@kado/coordinator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { enrollWorker, sharedDynamo, startStack, type Stack } from "../src";

/**
 * Cloud workers have no clones of their own: each claim carries a read-only
 * checkout, and the worker keeps a cache of repositories it has cloned.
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

/** A bare "remote" with one commit on main, standing in for GitHub. */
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
  return { bare, work, git };
};

const SECRET_TOKEN = "ghs_checkout_token_value";

describe("cloud worker", () => {
  it("clones from the claim's checkout, caches the clone, and never stores the token", async () => {
    const remote = await makeRemote();
    const issued: Array<string> = [];
    const checkout: CheckoutProvider = {
      checkout: async (assignment) => {
        issued.push(assignment.repository);
        return {
          url: `file://${remote.bare}`,
          token: SECRET_TOKEN,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        };
      },
    };
    stack = await startStack(dynamo, { checkout });

    const cloud = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
    });
    const laptop = await enrollWorker(stack, { name: "laptop" });

    const first = await stack.queueTask(
      "cloud-1",
      { writeFiles: { "a.txt": "a" } },
      { repository: "acme/app" },
    );
    // A laptop without that clone does not claim it.
    expect((await laptop.worker.runOnce()).kind).toBe("idle");
    expect(await cloud.worker.runOnce()).toEqual({
      kind: "finished",
      assignmentId: first.assignmentId,
      state: "succeeded",
    });

    const cache = join(cloud.home, "repos", "acme", "app");
    expect(existsSync(join(cache, ".git"))).toBe(true);
    expect(readFileSync(join(cache, ".git", "config"), "utf8")).not.toContain(
      SECRET_TOKEN,
    );

    // New work on the remote is fetched into the cached clone next time.
    await writeFile(join(remote.work, "NEW.md"), "new\n");
    remote.git(remote.work, "add", ".");
    remote.git(
      remote.work,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "more",
    );
    remote.git(remote.work, "push", "-q", remote.bare, "main");
    const second = await stack.queueTask(
      "cloud-2",
      { writeFiles: { "b.txt": "b" } },
      { repository: "acme/app" },
    );
    expect(await cloud.worker.runOnce()).toMatchObject({
      assignmentId: second.assignmentId,
      state: "succeeded",
    });
    const described = (
      await stack.admin<{ attempts: Array<{ baseSha?: string }> }>(
        "GET",
        `/v1/admin/assignments/${second.assignmentId}`,
      )
    ).body;
    expect(described.attempts[0].baseSha).toBe(
      remote.git(remote.work, "rev-parse", "main"),
    );

    expect(issued).toEqual(["acme/app", "acme/app"]);
  });

  it("refuses work it has no clone or checkout for", async () => {
    stack = await startStack(dynamo, {
      checkout: { checkout: async () => undefined },
    });
    const cloud = await enrollWorker(stack, {
      name: "kado",
      kind: "cloud",
    });
    await stack.queueTask("nowhere", {}, { repository: "acme/private" });
    expect(await cloud.worker.runOnce()).toMatchObject({ state: "failed" });
  });

  it("only gives checkouts to cloud workers", async () => {
    const issued: Array<string> = [];
    stack = await startStack(dynamo, {
      checkout: {
        checkout: async (a) => (issued.push(a.repository), undefined),
      },
    });
    const remote = await makeRemote();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: remote.work },
      repoName: "acme/app",
    });
    await stack.queueTask("laptop-1", {}, { repository: "acme/app" });
    expect(await laptop.worker.runOnce()).toMatchObject({ state: "succeeded" });
    expect(issued).toEqual([]);
  });
});
