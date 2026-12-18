import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdapterRegistry,
  containerArgv,
  openCodeLocalConfig,
  writeOpenCodeLocalConfig,
  type AgentAdapter,
  type RunContext,
} from "@kado/agents";
import {
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOTS,
  PROTOCOL_VERSION,
  type ClaimRequest,
} from "@kado/protocol";
import { afterEach, describe, expect, it } from "bun:test";
import { holdLock, lockCommand, ownerOf, probeLock } from "../src/accelerator";
import type { WorkerConfig } from "../src/config";
import { checkContainer, forContainer } from "../src/container";
import { checkLocalModel, localModelOf, modelsUrl } from "../src/local-model";
import { pause, readPaused, resume } from "../src/pause";
import { Worker } from "../src/worker";

const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

/** A local model server that lists these models, the way Ollama's /v1/models does. */
const modelServer = (models: Array<string>) => {
  const server = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/v1/models"
        ? Response.json({ object: "list", data: models.map((id) => ({ id })) })
        : new Response("not found", { status: 404 }),
  });
  servers.push(server);
  return `http://localhost:${server.port}/v1`;
};

const tempLock = async () =>
  join(await mkdtemp(join(tmpdir(), "kado-lock-")), "accelerator.lock");

describe("the accelerator lock", () => {
  it("uses lockf on macOS and flock elsewhere, both exiting 75 when busy", () => {
    expect(lockCommand("/l", ["true"], "darwin")).toEqual([
      "lockf",
      "-s",
      "-t",
      "0",
      "-k",
      "/l",
      "true",
    ]);
    expect(lockCommand("/l", ["true"], "linux")).toEqual([
      "flock",
      "-n",
      "-E",
      "75",
      "/l",
      "true",
    ]);
  });

  it("is busy while another job holds it, names that job, and is free once released", async () => {
    const file = await tempLock();
    expect(await probeLock(file)).toEqual({ held: false });
    const kay = await holdLock(file, { name: "kay-train", pid: 4242 });
    expect(kay).toBeDefined();
    expect(await probeLock(file)).toEqual({
      held: true,
      owner: "kay-train (pid 4242)",
    });
    // A second holder can't have it.
    expect(await holdLock(file, { owner: "kado-worker" })).toBeUndefined();
    await kay!.release();
    expect(await probeLock(file)).toEqual({ held: false });
    // What a holder wrote stays readable for people.
    expect(await ownerOf(file)).toBe("kay-train (pid 4242)");
  });
});

describe("local models", () => {
  it("picks OpenCode's local model unless told otherwise, with a key from the environment", () => {
    expect(
      localModelOf({
        localModels: {
          opencode: { baseUrl: "http://localhost:11434/v1", model: "qwen" },
        },
      }),
    ).toEqual({
      agent: "opencode",
      model: {
        baseUrl: "http://localhost:11434/v1",
        model: "qwen",
        api: "openai",
      },
    });
    expect(
      localModelOf(
        {
          localAgent: "claude",
          localModels: {
            claude: {
              baseUrl: "http://localhost:8000",
              model: "qwen",
              apiKeyEnv: "LOCAL_KEY",
            },
          },
        },
        { LOCAL_KEY: "k" },
      ),
    ).toEqual({
      agent: "claude",
      model: {
        baseUrl: "http://localhost:8000",
        model: "qwen",
        api: "anthropic",
        apiKey: "k",
      },
    });
    expect(localModelOf({})).toBeUndefined();
    expect(
      modelsUrl({
        baseUrl: "http://localhost:8000",
        model: "m",
        api: "anthropic",
      }),
    ).toBe("http://localhost:8000/v1/models");
  });

  it("gives OpenCode a provider config of its own, in the run's scratch folder", async () => {
    const local = {
      baseUrl: "http://localhost:11434/v1/",
      model: "qwen3.8:27b",
    };
    expect(openCodeLocalConfig(local)).toMatchObject({
      providers: {
        "kado-local": {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://localhost:11434/v1" },
          models: {
            "qwen3.8:27b": {
              name: "qwen3.8:27b",
              capabilities: { tools: true },
            },
          },
        },
      },
      model: "kado-local/qwen3.8:27b",
    });
    const scratch = await mkdtemp(join(tmpdir(), "kado-scratch-"));
    const written = await writeOpenCodeLocalConfig(local, scratch);
    expect(written.path.startsWith(scratch)).toBe(true);
    expect(written.env).toEqual({ OPENCODE_CONFIG: written.path });
    expect(JSON.parse(await readFile(written.path, "utf8")).model).toBe(
      "kado-local/qwen3.8:27b",
    );
  });

  it("is available only when the server answers and has the model", async () => {
    const baseUrl = modelServer(["qwen3.8:27b"]);
    expect(
      await checkLocalModel("opencode", { baseUrl, model: "qwen3.8:27b" }),
    ).toEqual({ available: true, agent: "opencode", model: "qwen3.8:27b" });
    const missing = await checkLocalModel("opencode", {
      baseUrl,
      model: "other",
    });
    expect(missing.available).toBe(false);
    expect(missing.detail).toContain("doesn't have other");
    const down = await checkLocalModel(
      "opencode",
      { baseUrl: "http://localhost:9/v1", model: "qwen3.8:27b" },
      fetch,
      1_000,
    );
    expect(down.available).toBe(false);
    expect(down.detail).toContain("didn't answer");
  });
});

/**
 * A coordinator that hands out one assignment and records every claim,
 * and the result.
 */
const fakeCoordinator = (assignment?: Record<string, unknown>) => {
  const claims: Array<ClaimRequest> = [];
  const results: Array<Record<string, unknown>> = [];
  const uploads: Array<string> = [];
  let handed = false;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/put/")) {
        uploads.push(await req.text());
        return new Response("ok");
      }
      const body = (await req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      if (path.endsWith("/skills")) {
        return Response.json({ skills: [] });
      }
      if (path === "/v1/claim") {
        claims.push(body as ClaimRequest);
        if (assignment && !handed && !body.paused) {
          handed = true;
          return Response.json({
            assignment,
            lease: { attemptId: "att_1", generation: 1, expiresAt },
            retryAfterMs: 0,
            member: { pool: "mercury", levels: ["small"], local: true },
          });
        }
        return Response.json({
          assignment: null,
          lease: null,
          retryAfterMs: 1000,
          member: { pool: "mercury", levels: ["small"], local: true },
        });
      }
      // Starting a run answers as a heartbeat does.
      if (path.endsWith("/heartbeat") || path.endsWith("/start")) {
        return Response.json({ expiresAt, cancelRequested: false });
      }
      if (path.endsWith("/events")) {
        return Response.json({ accepted: 1, duplicates: 0 });
      }
      if (path.endsWith("/uploads")) {
        const n = uploads.length + 1;
        return Response.json({
          url: `http://localhost:${server.port}/put/${n}`,
          ref: `/uploads/asg_1/${n}`,
        });
      }
      if (path.endsWith("/result")) {
        results.push(body);
        return Response.json({ state: "succeeded", duplicate: false });
      }
      if (path.endsWith("/reconcile")) {
        return Response.json({ decision: "requeued", state: "queued" });
      }
      return Response.json({});
    },
  });
  servers.push(server);
  return {
    url: `http://localhost:${server.port}`,
    claims,
    results,
    uploads,
  };
};

/** An "opencode" that notes, mid-run, whether the accelerator is held and what model it was given. */
class LockCheckingAgent implements AgentAdapter {
  public readonly id = "opencode";
  public readonly capabilities = {
    coding: true,
    resume: false,
    inputRequests: false,
    cancellation: true,
  };
  public seen: Array<{
    held: boolean;
    model?: string;
    baseUrl?: string;
    scratch?: string;
    container?: RunContext["container"];
  }> = [];
  public constructor(private readonly lock: string) {}
  public discover() {
    return Promise.resolve({ installed: true, version: "1.0.0" });
  }
  public validateConfig() {
    return { ok: true, problems: [] };
  }
  public async run(context: RunContext) {
    const state = await probeLock(this.lock);
    this.seen.push({
      held: state.held,
      model: context.localModel?.model,
      baseUrl: context.localModel?.baseUrl,
      scratch: context.scratchDir,
      container: context.container,
    });
    return { status: "completed" as const, summary: "nothing to change" };
  }
}

const makeRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), "kado-repo-"));
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "README.md"), "hello\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return dir;
};

const memberWorker = async (
  url: string,
  lock: string,
  agent: AgentAdapter,
  extra: Partial<WorkerConfig> = {},
  dockerUp = true,
) => {
  const home = await mkdtemp(join(tmpdir(), "kado-home-"));
  const config: WorkerConfig = {
    coordinatorUrl: url,
    workerId: "wrk_member",
    token: "kwt_test",
    machineName: "member",
    repositories: { "mercuryco/web": { path: await makeRepo() } },
    localModels: {
      opencode: { baseUrl: modelServer(["qwen3.8:27b"]), model: "qwen3.8:27b" },
    },
    accelerator: { lock },
    container: { runtime: "docker" },
    ...extra,
  };
  return {
    home,
    worker: new Worker({
      config,
      home,
      registry: new AdapterRegistry([agent]),
      checkContainer: async (runtime) =>
        dockerUp
          ? { available: true, runtime, version: "27.3.1" }
          : { available: false, runtime, detail: "docker didn't answer" },
    }),
  };
};

const juniorWork = {
  assignmentId: "asg_1",
  taskId: "tsk_1",
  title: "Fix a typo",
  instructions: "fix it",
  repository: "mercuryco/web",
  baseRef: "main",
  requiredCapabilities: [],
  kind: "code",
  tier: "small",
  role: {
    name: "jr-engineer",
    displayName: "Jr Engineer",
    agent: "local",
    image: "registry.example.com/team/jr-tools:2",
  },
};

describe("a pool member's pause and accelerator", () => {
  it("claims nothing while another job holds the accelerator, and says who", async () => {
    const coordinator = fakeCoordinator(juniorWork);
    const lock = await tempLock();
    const agent = new LockCheckingAgent(lock);
    const { worker } = await memberWorker(coordinator.url, lock, agent);
    const kay = (await holdLock(lock, { name: "kay-train", pid: 77 }))!;
    try {
      expect(await worker.runOnce()).toMatchObject({ kind: "idle" });
      expect(coordinator.claims[0]).toMatchObject({
        paused: true,
        pausedReason: "accelerator held by kay-train (pid 77)",
        localModel: { available: true, model: "qwen3.8:27b" },
      });
      expect(agent.seen).toEqual([]);
    } finally {
      await kay.release();
    }
  });

  it("holds the accelerator on the host through a local run in the role's container, and lets it go after", async () => {
    const coordinator = fakeCoordinator(juniorWork);
    const lock = await tempLock();
    const agent = new LockCheckingAgent(lock);
    const { worker } = await memberWorker(coordinator.url, lock, agent);
    expect(await worker.runOnce()).toMatchObject({ kind: "finished" });
    expect(coordinator.claims[0].paused).toBeUndefined();
    // Mid-run, anyone else trying the lock found it held.
    expect(agent.seen).toHaveLength(1);
    expect(agent.seen[0]).toMatchObject({ held: true, model: "qwen3.8:27b" });
    expect(agent.seen[0].scratch).toBeDefined();
    // The agent runs in the role's image; the model server stays on the
    // host, reached from the container.
    expect(agent.seen[0].container).toMatchObject({
      bin: "docker",
      image: "registry.example.com/team/jr-tools:2",
    });
    expect(agent.seen[0].container?.mounts).toContain(agent.seen[0].scratch);
    expect(agent.seen[0].baseUrl).toStartWith("http://host.docker.internal:");
    expect(coordinator.claims[0].container).toMatchObject({ available: true });
    expect(await probeLock(lock)).toEqual({ held: false });
    expect(await ownerOf(lock)).toContain("kado-worker");
    expect(coordinator.results[0]).toMatchObject({
      provenance: {
        role: "jr-engineer",
        model: "qwen3.8:27b",
        agent: "opencode",
      },
    });
    // Told it's a member, it now claims for any repository.
    await worker.runOnce();
    expect(coordinator.claims[1].anyRepository).toBe(true);
  });

  it("pauses by hand and resumes", async () => {
    const coordinator = fakeCoordinator(juniorWork);
    const lock = await tempLock();
    const agent = new LockCheckingAgent(lock);
    const { worker, home } = await memberWorker(coordinator.url, lock, agent);
    await pause(home, "demo");
    expect(await readPaused(home)).toMatchObject({ reason: "demo" });
    expect(await worker.runOnce()).toMatchObject({ kind: "idle" });
    expect(coordinator.claims[0]).toMatchObject({
      paused: true,
      pausedReason: "paused by hand: demo",
    });
    expect(await resume(home)).toBe(true);
    expect(await worker.runOnce()).toMatchObject({ kind: "finished" });
    expect(agent.seen).toHaveLength(1);
  });

  it("pauses while a watched lock file is held", async () => {
    const coordinator = fakeCoordinator(juniorWork);
    const lock = await tempLock();
    const other = await tempLock();
    const { worker } = await memberWorker(
      coordinator.url,
      lock,
      new LockCheckingAgent(lock),
      { pause: { whileLocked: [other] } },
    );
    const held = (await holdLock(other, { name: "backup" }))!;
    try {
      await worker.runOnce();
      expect(coordinator.claims[0]).toMatchObject({ paused: true });
      expect(coordinator.claims[0].pausedReason).toContain("held by backup");
    } finally {
      await held.release();
    }
  });

  it("hands work back and says so when it has no container runtime", async () => {
    const coordinator = fakeCoordinator(juniorWork);
    const lock = await tempLock();
    const agent = new LockCheckingAgent(lock);
    const { worker } = await memberWorker(
      coordinator.url,
      lock,
      agent,
      {},
      false,
    );
    // Told it's a member by this claim, it gives the work back unstarted.
    await worker.runOnce();
    expect(coordinator.claims[0].container).toMatchObject({
      available: false,
      detail: "docker didn't answer",
    });
    expect(agent.seen).toEqual([]);
  });

  it("reports its local model unavailable when the server lacks it", async () => {
    const coordinator = fakeCoordinator();
    const lock = await tempLock();
    const { worker } = await memberWorker(
      coordinator.url,
      lock,
      new LockCheckingAgent(lock),
      {
        localModels: {
          opencode: { baseUrl: modelServer(["llama"]), model: "qwen3.8:27b" },
        },
      },
    );
    expect(await worker.availability()).toMatchObject({
      paused: false,
      localModel: { available: false },
    });
  });

  it("leaves cloud workers and machines without a local model as they were", async () => {
    const coordinator = fakeCoordinator();
    const lock = await tempLock();
    const { worker } = await memberWorker(
      coordinator.url,
      lock,
      new LockCheckingAgent(lock),
      { kind: "cloud" },
    );
    expect(await worker.availability()).toEqual({ paused: false });
    await worker.runOnce();
    expect(coordinator.claims[0].paused).toBeUndefined();
    expect(coordinator.claims[0].localModel).toBeUndefined();
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

describe("containers on self-hosted workers", () => {
  it("run the agent with the runtime, folders at their own paths, environment by name only", () => {
    const argv = containerArgv(
      {
        bin: "docker",
        image: "kado-worker:local",
        mounts: ["/w/scratch"],
        user: "501:20",
      },
      {
        bin: "opencode",
        argv: ["run", "--format", "json"],
        cwd: "/w/tree",
        env: { OPENCODE_CONFIG: "/w/scratch/opencode.json", PATH: "/x" },
        stdin: true,
      },
      { ANTHROPIC_API_KEY: "test-key" },
    );
    expect(argv).toEqual([
      "run",
      "--rm",
      "-i",
      "--add-host=host.docker.internal:host-gateway",
      "--user",
      "501:20",
      "-v",
      "/w/tree:/w/tree",
      "-v",
      "/w/scratch:/w/scratch",
      "-w",
      "/w/tree",
      "-e",
      "OPENCODE_CONFIG",
      "-e",
      "ANTHROPIC_API_KEY",
      "kado-worker:local",
      "opencode",
      "run",
      "--format",
      "json",
    ]);
    // No value ever reaches the command line.
    expect(argv.join(" ")).not.toContain("test-key");
  });

  it("reach a host model server as host.docker.internal", () => {
    expect(
      forContainer({ baseUrl: "http://localhost:11434/v1", model: "q" })
        .baseUrl,
    ).toBe("http://host.docker.internal:11434/v1");
    expect(
      forContainer({ baseUrl: "http://127.0.0.1:8000", model: "q" }).baseUrl,
    ).toBe("http://host.docker.internal:8000");
    expect(
      forContainer({ baseUrl: "http://gpu.example.com/v1", model: "q" })
        .baseUrl,
    ).toBe("http://gpu.example.com/v1");
  });

  it("say when the runtime doesn't answer", async () => {
    expect(await checkContainer("kado-no-such-runtime")).toMatchObject({
      available: false,
      runtime: "kado-no-such-runtime",
    });
  });
});

/** An adapter that saves the given files in the screenshots folder it was given. */
class ScreenshotAgent implements AgentAdapter {
  public readonly capabilities = {
    coding: true,
    resume: false,
    inputRequests: false,
    cancellation: true,
  };
  public dir: string | undefined;
  public constructor(
    private readonly files: (dir: string) => Promise<void>,
    public readonly id = "claude",
  ) {}
  public discover() {
    return Promise.resolve({ installed: true, version: "1.0.0" });
  }
  public validateConfig() {
    return { ok: true, problems: [] };
  }
  public async run(context: RunContext) {
    this.dir = context.screenshotsDir;
    if (context.screenshotsDir) await this.files(context.screenshotsDir);
    return { status: "completed" as const, summary: "nothing to change" };
  }
}

describe("a build run's screenshots, without qa.origins or a browser label", () => {
  const buildWork = {
    assignmentId: "asg_1",
    taskId: "tsk_1",
    title: "Render the preview",
    instructions: "screenshot it",
    repository: "mercuryco/web",
    baseRef: "main",
    requiredCapabilities: [],
    kind: "code",
    tier: "small",
  };
  const run = async (
    files: (dir: string) => Promise<void>,
    work: Record<string, unknown> = buildWork,
    adapterId = "claude",
  ) => {
    const coordinator = fakeCoordinator(work);
    const agent = new ScreenshotAgent(files, adapterId);
    const { worker } = await memberWorker(
      coordinator.url,
      await tempLock(),
      agent,
    );
    await worker.runOnce();
    const outcome = coordinator.results[0] as {
      screenshots?: Array<{ name: string; ref: string }>;
    };
    return { agent, coordinator, screenshots: outcome?.screenshots ?? [] };
  };

  it("uploads PNG, JPEG and WebP files from the folder the agent was given and reports their refs", async () => {
    const { agent, coordinator, screenshots } = await run(async (dir) => {
      await writeFile(join(dir, "a.png"), "png");
      await writeFile(join(dir, "b.jpg"), "jpeg");
      await writeFile(join(dir, "c.webp"), "webp");
      await writeFile(join(dir, "notes.txt"), "not an image");
    });
    expect(agent.dir).toMatch(/scratch\/att_1\/screenshots$/);
    expect(screenshots.map((s) => s.name)).toEqual([
      "a.png",
      "b.jpg",
      "c.webp",
    ]);
    expect(screenshots.every((s) => s.ref.startsWith("/uploads/asg_1/"))).toBe(
      true,
    );
    expect(coordinator.uploads).toEqual(["png", "jpeg", "webp"]);
  });

  it("gives a non-Claude adapter's code run the folder, and a review run none", async () => {
    const save = async (dir: string) => {
      await writeFile(join(dir, "a.png"), "png");
    };
    for (const id of ["codex", "opencode"]) {
      const code = await run(save, buildWork, id);
      expect(code.agent.dir).toMatch(/scratch\/att_1\/screenshots$/);
      expect(code.screenshots.map((s) => s.name)).toEqual(["a.png"]);
    }
    const review = await run(save, { ...buildWork, kind: "review" }, "codex");
    expect(review.agent.dir).toBeUndefined();
  });

  it("skips symlinks, files over the size cap and files beyond the count cap", async () => {
    const outside = join(
      await mkdtemp(join(tmpdir(), "kado-outside-")),
      "x.png",
    );
    await writeFile(outside, "secret");
    const { screenshots, coordinator } = await run(async (dir) => {
      await symlink(outside, join(dir, "0-link.png"));
      await writeFile(join(dir, "1-big.png"), "");
      await truncate(join(dir, "1-big.png"), MAX_SCREENSHOT_BYTES + 1);
      for (let i = 0; i < MAX_SCREENSHOTS + 3; i++) {
        await writeFile(join(dir, `2-${String(i).padStart(3, "0")}.png`), "ok");
      }
    });
    expect(screenshots).toHaveLength(MAX_SCREENSHOTS);
    expect(screenshots.map((s) => s.name)).not.toContain("0-link.png");
    expect(screenshots.map((s) => s.name)).not.toContain("1-big.png");
    expect(coordinator.uploads).not.toContain("secret");
  });

  it("uploads nothing when the agent replaces the folder with a symlink to an outside directory", async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), "kado-outside-"));
    await writeFile(join(outsideDir, "leak.png"), "secret");
    const { screenshots, coordinator } = await run(async (dir) => {
      await rm(dir, { recursive: true, force: true });
      await symlink(outsideDir, dir);
    });
    expect(screenshots).toEqual([]);
    expect(coordinator.uploads).toEqual([]);
  });
});
