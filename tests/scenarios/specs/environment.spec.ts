import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAgent } from "@kado/agents";
import type { DynamoDbLocal } from "@kado/coordinator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  enrollWorker,
  makeRepo,
  sharedDynamo,
  startStack,
  type Stack,
} from "../src";

/**
 * Before the agent starts, the repository's own setup runs against tool
 * caches kept across tasks, and the agent hears how it went.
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

describe("the development environment", () => {
  it("runs the repository's setup before the agent, with caches it keeps", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    await mkdir(join(repo.dir, ".kado"), { recursive: true });
    await writeFile(
      join(repo.dir, ".kado", "setup.sh"),
      'echo "synced" > "$KADO_CACHE/state"\n',
    );
    execFileSync("git", ["add", "."], { cwd: repo.dir });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "setup"],
      { cwd: repo.dir },
    );
    await stack.queueTask("env-1", {
      writeFiles: { "fix.txt": "fixed\n" },
      summary: "fixed it\n\nSetup: sudo apt-get install -y libvips",
    });
    const agent = new FakeAgent();
    const cache = await mkdtemp(join(tmpdir(), "kado-tools-"));
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      agent,
      toolCacheDir: cache,
    });
    (laptop.config as { runSetup?: boolean }).runSetup = true;
    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });
    expect(agent.runs[0].environment).toEqual({
      lines: ["- app: ran its setup (.kado/setup.sh)."],
      managed: true,
    });
    expect(agent.runs[0].env?.PATH).toContain(join(cache, "mise", "shims"));
    expect(agent.runs[0].env?.MISE_DATA_DIR).toBe(join(cache, "mise"));
    expect(await readFile(join(cache, "repos", "app", "state"), "utf8")).toBe(
      "synced\n",
    );
  }, 60_000);
});
