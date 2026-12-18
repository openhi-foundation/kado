import { spawn, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import {
  PUBLISHED_WORKER_IMAGE,
  readWorkerConfig,
  writeWorkerConfig,
} from "@kado/worker";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  checkContainerRuntime,
  createCliUi,
  defaultSizes,
  detectTooling,
  dockerSockets,
  ensureContainerImage,
  findModelServers,
  highestSize,
  launchAgentPlist,
  normalizeModelServerUrl,
  parseRepoSpecs,
  parseTooling,
  probeServer,
  readHostSettings,
  readPendingJoin,
  renderGuide,
  signIn,
  systemdUnit,
  UserClient,
  waitForApproval,
  waitForContainerRuntime,
  WorkerService,
  workerConfigFor,
  writeHostSettings,
  writePendingJoin,
  writeSession,
  writeWorkerEnv,
} from "../src";
import { serviceProgram } from "../src/commands";

/** A fake installation: device sign-in, pools and joining, as the routes answer. */
const coordinator = () => {
  const state = {
    polls: 0,
    approved: false,
    denied: false,
    joins: [] as Array<unknown>,
  };
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const json = (body: unknown, status = 200) =>
        Response.json(body, { status });
      const auth = request.headers.get("authorization");
      switch (`${request.method} ${url.pathname}`) {
        case "POST /v1/auth/device":
          return json({
            deviceCode: "kdc_BBBBCCCC.secret",
            userCode: "BBBB-CCCC",
            verificationUri: `${url.origin}/v1/auth/device`,
            verificationUriComplete: `${url.origin}/v1/auth/device?code=BBBB-CCCC`,
            expiresIn: 900,
            interval: 5,
          });
        case "POST /v1/auth/device/token":
          return json(
            ++state.polls < 3
              ? { status: "pending" }
              : {
                  status: "approved",
                  token: "kus_test.session",
                  login: "bob",
                  expiresAt: "2026-12-11T00:00:00.000Z",
                },
          );
      }
      if (auth !== "Bearer kus_test.session") {
        return json({ error: "unauthorized", message: "sign in first" }, 401);
      }
      switch (`${request.method} ${url.pathname}`) {
        case "GET /v1/me/pools":
          return json({
            pools: [{ pool: "initech", owners: ["initech"], admin: false }],
          });
        case "POST /v1/me/workers": {
          state.joins.push(await request.json());
          return json({
            status: "pending",
            requestId: `jrq_${state.joins.length}`,
          });
        }
        case "GET /v1/me/join-requests/jrq_1":
        case "GET /v1/me/join-requests/jrq_2":
          return json(
            state.approved
              ? {
                  status: "enrolled",
                  workerId: "wrk_1",
                  token: "kwt_wrk_1.s",
                  pool: "initech",
                  sizes: ["tiny", "small"],
                  local: true,
                }
              : state.denied
                ? {
                    status: "denied",
                    requestId: url.pathname.split("/").at(-1),
                  }
                : {
                    status: "pending",
                    requestId: url.pathname.split("/").at(-1),
                  },
          );
      }
      return json({ error: "not_found", message: "no such route" }, 404);
    },
  });
  return { server, state, url: `http://127.0.0.1:${server.port}` };
};

/** A fake OpenAI-compatible model server, as Ollama answers `/v1/models`. */
let models: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  models = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === "/v1/models"
        ? Response.json({
            object: "list",
            data: [{ id: "qwen3:8b" }, { id: "gemma3:4b" }],
          })
        : new Response("no", { status: 404 }),
  });
});
afterAll(() => models.stop(true));

const fakeBin = async (...commands: Array<string>) => {
  const dir = await mkdtemp(join(tmpdir(), "kado-bin-"));
  for (const command of commands) {
    await writeFile(join(dir, command), "#!/bin/sh\necho 1.0.0\n");
    await chmod(join(dir, command), 0o755);
  }
  return dir;
};

describe("finding what this computer has", () => {
  it("finds an OpenAI-compatible server and lists its models, skipping ports nobody answers", async () => {
    const found = await findModelServers({
      servers: [
        { name: "Ollama", port: models.port! },
        { name: "nobody", port: 1 },
      ],
    });
    expect(found).toEqual([
      {
        name: "Ollama",
        baseUrl: `http://127.0.0.1:${models.port}/v1`,
        models: ["qwen3:8b", "gemma3:4b"],
      },
    ]);
  });

  it("normalizes model server URLs to include /v1 when no path is given", () => {
    expect(normalizeModelServerUrl("http://127.0.0.1:1234")).toBe(
      "http://127.0.0.1:1234/v1",
    );
    expect(normalizeModelServerUrl("http://127.0.0.1:1234/")).toBe(
      "http://127.0.0.1:1234/v1",
    );
    expect(normalizeModelServerUrl("http://127.0.0.1:1234/v1/")).toBe(
      "http://127.0.0.1:1234/v1",
    );
    expect(normalizeModelServerUrl("http://127.0.0.1:1234/openai/v1")).toBe(
      "http://127.0.0.1:1234/openai/v1",
    );
  });

  it("parses --repo specs via git rev-parse and rejects non-git directories", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "kado-repo-"));
    const subDir = join(repoDir, "nested");
    await mkdir(subDir, { recursive: true });
    spawnSync("git", ["init"], { cwd: repoDir });
    const parsed = await parseRepoSpecs([`acme/app=${subDir}`]);
    expect(parsed["acme/app"]?.path).toBe(await realpath(repoDir));

    const notGit = await mkdtemp(join(tmpdir(), "kado-nogit-"));
    await expect(parseRepoSpecs([`acme/app=${notGit}`])).rejects.toThrow(
      /not a git repository/,
    );
    await expect(parseRepoSpecs(["malformed"])).rejects.toThrow(
      /--repo expects name=path/,
    );
  });
});

describe("local model credentials", () => {
  const runSetup = async (
    args: string[],
    answers = "",
    saved?: Record<string, string>,
  ) => {
    const { server, url, state } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    const bin = await fakeBin("docker");
    try {
      if (saved) await writeWorkerEnv(saved, home);
      await writeSession(
        {
          url,
          token: "kus_test.session",
          login: "bob",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        home,
      );
      const child = spawn(
        process.execPath,
        [
          resolve(__dirname, "..", "src", "main.ts"),
          "worker",
          "setup",
          "--no-service",
          "--docker",
          join(bin, "docker"),
          "--pool",
          "initech",
          "--sizes",
          "tiny",
          ...args,
        ],
        {
          env: {
            HOME: home,
            KADO_HOME: home,
            PATH: `${bin}:/usr/bin:/bin`,
            FIRST_KEY: "first-test-key",
            SECOND_KEY: "second-test-key",
          },
        },
      );
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
      const closed = new Promise<number | null>((done, reject) => {
        child.once("error", reject);
        child.once("close", done);
      });
      child.stdin.end(answers);
      const code = await closed;
      const pending = await readPendingJoin(home);
      for (const key of ["first-test-key", "second-test-key"]) {
        expect(out).not.toContain(key);
        expect(JSON.stringify([pending, state.joins])).not.toContain(key);
      }
      return { code, out, model: pending?.config.localModels?.opencode };
    } finally {
      await server.stop(true);
      await rm(home, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    }
  };

  it("scans multiple authentication challenges without attaching keys or retrying", async () => {
    const requests: Headers[] = [];
    const fetcher = Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        requests.push(new Headers(init?.headers));
        return new Response(null, {
          status:
            new URL(url instanceof Request ? url.url : url).port === "1234"
              ? 401
              : 403,
        });
      },
      { preconnect: () => undefined },
    );
    // Even a caller passing extra options must not authenticate port scans.
    const options = {
      apiKey: "never-send",
      fetcher,
      servers: [
        { name: "one", port: 1234 },
        { name: "two", port: 8000 },
      ],
    };
    const found = await findModelServers(options);
    expect(found.map((server) => server.needsAuth)).toEqual([true, true]);
    expect(requests).toHaveLength(2);
    for (const headers of requests) {
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("x-api-key")).toBe(false);
    }
  });

  it("asks which server may use a supplied key before listing models", async () => {
    const url = `http://127.0.0.1:${models.port}`;
    const result = await runSetup(
      ["--api-key-env", "FIRST_KEY"],
      `${url}\n1\ny\n`,
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("Local server URL for --api-key-env");
    expect(result.model).toEqual({
      baseUrl: `${url}/v1`,
      model: "qwen3:8b",
      apiKeyEnv: "FIRST_KEY",
    });
  });

  it("refuses reserved environment names before probing a server", async () => {
    const result = await runSetup([
      "--yes",
      "--api-key-env",
      "HOME",
      "--local-model-url",
      `http://127.0.0.1:${models.port}`,
    ]);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("non-reserved");
    expect(result.model).toBeUndefined();
  });

  it("does not leave a different saved key active for the selected server", async () => {
    const result = await runSetup(
      [
        "--yes",
        "--api-key-env",
        "FIRST_KEY",
        "--local-model-url",
        `http://127.0.0.1:${models.port}`,
      ],
      "",
      { FIRST_KEY: "old-test-key" },
    );
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("worker service clear-keys FIRST_KEY");
    expect(result.out).not.toContain("old-test-key");
    expect(result.model).toBeUndefined();
  });

  it("requires an explicit URL before using a key in unattended setup", async () => {
    const result = await runSetup(["--yes", "--api-key-env", "UNSET_KEY"]);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("--local-model-url");
    expect(result.model).toBeUndefined();
  });

  it("keeps each key on its selected URL and forgets it when switching to a public model", async () => {
    const requests: Array<[string, string | null, string | null]> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const auth = request.headers.get("authorization");
        requests.push([path, auth, request.headers.get("x-api-key")]);
        if (
          path === "/private/v1/models" &&
          auth !== "Bearer second-test-key"
        ) {
          return new Response(null, { status: 401 });
        }
        return Response.json({ data: [{ id: "qwen" }] });
      },
    });
    try {
      const origin = server.url.origin;
      const flags = ["--local-model-url", origin, "--api-key-env", "FIRST_KEY"];
      const keyed = await runSetup([...flags, "--yes"]);
      expect(keyed.code).toBe(0);
      expect(keyed.model).toEqual({
        baseUrl: origin + "/v1",
        model: "qwen",
        apiKeyEnv: "FIRST_KEY",
      });
      // Choose a custom server twice, then accept the public model.
      const switched = await runSetup(
        flags,
        `2\n${origin}/private/v1\nSECOND_KEY\n2\n${origin}/public/v1\n1\ny\n`,
      );
      expect(requests).toEqual([
        ["/v1/models", "Bearer first-test-key", "first-test-key"],
        ["/v1/models", "Bearer first-test-key", "first-test-key"],
        ["/private/v1/models", null, null],
        ["/private/v1/models", "Bearer second-test-key", "second-test-key"],
        ["/public/v1/models", null, null],
      ]);
      expect(switched.code).toBe(0);
      expect(switched.model).toEqual({
        baseUrl: origin + "/public/v1",
        model: "qwen",
      });
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  it("does not follow a redirect with local model credentials", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        paths.push(url.pathname);
        return url.pathname === "/v1/models"
          ? Response.redirect(new URL("/unrelated", url).href, 307)
          : Response.json({ data: [{ id: "other" }] });
      },
    });
    try {
      const result = await probeServer(
        "local",
        server.url.origin,
        fetch,
        1_500,
        "test-key",
      );
      expect(paths).toEqual(["/v1/models"]);
      expect(result).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });
});

describe("the container runtime", () => {
  const up = async () => ({
    available: true,
    runtime: "docker",
    version: "28.1.1",
  });

  it("finds docker on PATH, and says how to get the task image when it's missing", async () => {
    const path = await fakeBin("docker");
    const found = await checkContainerRuntime({
      path,
      home: "/nowhere",
      check: up,
      inspect: async () => false,
    });
    expect(found.runtime).toBe(join(path, "docker"));
    expect(found.status.available).toBe(true);
    expect(found.image).toBe("kado-worker:local");
    expect(found.imagePresent).toBe(false);
    expect(found.hints[0]).toContain(
      "docker build --build-arg AGENTS=claude,codex,opencode -f infra/worker/Dockerfile -t kado-worker:local .",
    );
    expect(found.hints[0]).toContain("docker tag <image> kado-worker:local");
    expect(detectTooling(found)).toEqual(["browser"]);
  });

  it("finds OrbStack's docker in its own folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-orb-"));
    await mkdir(join(home, ".orbstack", "bin"), { recursive: true });
    await writeFile(join(home, ".orbstack", "bin", "docker"), "#!/bin/sh\n");
    await chmod(join(home, ".orbstack", "bin", "docker"), 0o755);
    const found = await checkContainerRuntime({
      os: "darwin",
      home,
      path: await fakeBin(),
      check: up,
      inspect: async () => true,
    });
    expect(found.runtime).toBe(posix.join(home, ".orbstack", "bin", "docker"));
    expect(found.imagePresent).toBe(true);
    expect(found.hints).toEqual([]);
  });

  it("says clearly when there's none, and how to get one", async () => {
    const empty = await mkdtemp(join(tmpdir(), "kado-none-"));
    const none = await checkContainerRuntime({
      os: "darwin",
      home: empty,
      path: await fakeBin(),
      sockets: dockerSockets("darwin", empty).slice(1),
    });
    expect(none.status.available).toBe(false);
    expect(none.status.detail).toContain("no docker command");
    expect(none.hints[0]).toContain("brew install --cask orbstack");
    expect(none.hints[0]).toContain("Docker Desktop");
    expect(detectTooling(none)).toEqual([]);

    const linux = await checkContainerRuntime({
      os: "linux",
      home: "/nowhere",
      path: await fakeBin(),
      sockets: [],
    });
    expect(linux.hints[0]).toContain("https://docs.docker.com/engine/install/");
  });

  it("names a socket with no docker command, and a runtime that doesn't answer", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-sock-"));
    await mkdir(join(home, ".orbstack", "run"), { recursive: true });
    await writeFile(join(home, ".orbstack", "run", "docker.sock"), "");
    // Not /var/run/docker.sock, which this computer may have.
    const socket = await checkContainerRuntime({
      os: "darwin",
      home,
      path: await fakeBin(),
      sockets: dockerSockets("darwin", home).slice(1),
    });
    expect(socket.socket).toBe(
      posix.join(home, ".orbstack", "run", "docker.sock"),
    );
    expect(socket.hints[0]).toContain("brew install docker");

    const down = await checkContainerRuntime({
      os: "darwin",
      runtime: "/usr/local/bin/docker",
      check: async () => ({
        available: false,
        runtime: "/usr/local/bin/docker",
        detail: "Cannot connect to the Docker daemon",
      }),
    });
    expect(down.status.available).toBe(false);
    expect(down.hints[0]).toContain("start Docker Desktop or OrbStack");
  });

  it("declares no browser for another image, and takes tooling as a flag", () => {
    expect(
      detectTooling({
        status: { available: true },
        image: PUBLISHED_WORKER_IMAGE,
      }),
    ).toEqual(["browser"]);
    expect(
      detectTooling({
        status: { available: true },
        image:
          "ghcr.io/openhi-foundation/kado-worker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      }),
    ).toEqual(["browser"]);
    expect(
      detectTooling({
        status: { available: true },
        image: "example/designer:1",
      }),
    ).toEqual([]);
    expect(parseTooling("Browser, figma,browser")).toEqual([
      "browser",
      "figma",
    ]);
    expect(parseTooling("none")).toEqual([]);
    expect(() => parseTooling("web browser")).toThrow("lowercase words");
  });

  it("auto-pulls the published image when missing locally, and respects --no-pull", async () => {
    const pulled: Array<string> = [];
    const localPresent = await ensureContainerImage({
      runtime: "docker",
      image: "kado-worker:local",
      fallbackPublished: PUBLISHED_WORKER_IMAGE,
      inspect: async (_bin, img) => img === "kado-worker:local",
      puller: async (_bin, img) => {
        pulled.push(img);
        return { ok: true };
      },
    });
    expect(localPresent).toEqual({
      image: "kado-worker:local",
      present: true,
      pulled: false,
    });
    expect(pulled).toEqual([]);

    const fallbackPulled = await ensureContainerImage({
      runtime: "docker",
      image: "kado-worker:local",
      fallbackPublished: PUBLISHED_WORKER_IMAGE,
      inspect: async () => false,
      puller: async (_bin, img) => {
        pulled.push(img);
        return { ok: true };
      },
    });
    expect(fallbackPulled).toEqual({
      image: PUBLISHED_WORKER_IMAGE,
      present: true,
      pulled: true,
    });
    expect(pulled).toEqual([PUBLISHED_WORKER_IMAGE]);

    const noPull = await ensureContainerImage({
      runtime: "docker",
      image: "kado-worker:local",
      fallbackPublished: PUBLISHED_WORKER_IMAGE,
      pull: false,
      inspect: async () => false,
      puller: async () => ({ ok: true }),
    });
    expect(noPull.present).toBe(false);
    expect(noPull.hint).toContain("kado-worker:local");

    const noPullCachedFallback = await ensureContainerImage({
      runtime: "docker",
      image: "kado-worker:local",
      fallbackPublished: PUBLISHED_WORKER_IMAGE,
      pull: false,
      inspect: async (_bin, img) => img === PUBLISHED_WORKER_IMAGE,
      puller: async () => {
        throw new Error("should not pull");
      },
    });
    expect(noPullCachedFallback).toEqual({
      image: PUBLISHED_WORKER_IMAGE,
      present: true,
      pulled: false,
    });

    const failed = await ensureContainerImage({
      runtime: "docker",
      image: "ghcr.io/example/custom:1",
      inspect: async () => false,
      puller: async () => ({ ok: false, error: "unauthorized" }),
    });
    expect(failed.present).toBe(false);
    expect(failed.hint).toContain("unauthorized");
  });

  it("waits with bounded backoff until the container runtime answers or stops cleanly", async () => {
    let calls = 0;
    const sleeps: Array<number> = [];
    const logs: Array<string> = [];
    const ready = await waitForContainerRuntime({
      backoffMs: [10, 25],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (line) => logs.push(line),
      check: async () => {
        calls++;
        return calls < 3
          ? {
              runtime: "docker",
              status: { available: false, detail: "daemon stopped" },
              image: "kado-worker:local",
              hints: [],
            }
          : {
              runtime: "docker",
              status: { available: true, runtime: "docker", version: "28.1.1" },
              image: "kado-worker:local",
              imagePresent: true,
              hints: [],
            };
      },
    });
    expect(ready?.status.available).toBe(true);
    expect(sleeps).toEqual([10, 25]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain("waiting for container runtime");
    expect(logs[1]).toContain("container runtime ready");

    let stop = false;
    const cancelled = await waitForContainerRuntime({
      backoffMs: [10],
      shouldStop: () => stop,
      sleep: async () => {
        stop = true;
      },
      check: async () => ({
        status: { available: false, detail: "daemon stopped" },
        image: "kado-worker:local",
        hints: [],
      }),
    });
    expect(cancelled).toBeUndefined();

    // Aborting via AbortSignal exits immediately instead of waiting out a 30s backoff.
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 15);
    const aborted = await waitForContainerRuntime({
      backoffMs: [30_000],
      signal: ac.signal,
      check: async () => ({
        status: { available: false, detail: "daemon stopped" },
        image: "kado-worker:local",
        hints: [],
      }),
    });
    expect(aborted).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("sizes", () => {
  it("derives default sizes from defaultMaxSize and computes highestSize in canonical order", () => {
    expect(defaultSizes(true)).toEqual(["tiny", "small"]);
    expect(defaultSizes(false)).toEqual(["tiny", "small", "medium", "large"]);
    expect(highestSize(["large", "small"])).toBe("large");
    expect(highestSize(["huge", "tiny"])).toBe("huge");
  });
});

describe("the worker config", () => {
  it("is written in the format the worker reads, accelerator lock on by default", () => {
    const config = workerConfigFor(
      {
        coordinatorUrl: "https://api.kado.test",
        machineName: "studio-mac",
        localAgent: "opencode",
        localModel: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" },
        acceleratorLock: true,
      },
      { conversationsFor: ["initech"], workerId: "old", token: "old" },
      "darwin",
    );
    expect(config).toEqual({
      repositories: {},
      conversationsFor: ["initech"],
      kind: "laptop",
      coordinatorUrl: "https://api.kado.test",
      machineName: "studio-mac",
      localAgent: "opencode",
      localModels: {
        opencode: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" },
      },
      accelerator: {
        lock: expect.stringContaining(
          "Library/Application Support/OpenHI/accelerator.lock",
        ),
      },
    });
    const off = workerConfigFor(
      {
        coordinatorUrl: "https://api.kado.test",
        machineName: "m",
        localAgent: "opencode",
        localModel: { baseUrl: "http://x/v1", model: "m" },
        acceleratorLock: false,
      },
      undefined,
      "linux",
    );
    expect(off.accelerator).toBe(false);
  });

  it("records tooling, and the docker command and image only when not the defaults", () => {
    const base = {
      coordinatorUrl: "https://api.kado.test",
      machineName: "m",
      acceleratorLock: true,
    };
    const orb = workerConfigFor({
      ...base,
      tooling: ["browser"],
      container: {
        runtime: "/Users/pat/.orbstack/bin/docker",
        image: "kado-worker:local",
      },
    });
    expect(orb.tooling).toEqual(["browser"]);
    expect(orb.container).toEqual({
      runtime: "/Users/pat/.orbstack/bin/docker",
    });
    const plain = workerConfigFor(
      { ...base, container: { runtime: "docker" } },
      { container: { image: "old" }, tooling: ["figma"] },
    );
    expect(plain.container).toBeUndefined();
    expect(plain.tooling).toBeUndefined();

    const withEgress = workerConfigFor({
      ...base,
      container: {
        egress: { image: "ghcr.io/openhi-foundation/kado-egress:latest" },
      },
    });
    expect(withEgress.container).toEqual({
      egress: { image: "ghcr.io/openhi-foundation/kado-egress:latest" },
    });

    const noEgress = workerConfigFor({
      ...base,
      container: { egress: false },
    });
    expect(noEgress.container).toEqual({ egress: false });
  });
});

describe("the login service", () => {
  const spec = {
    program: ["/Users/pat/.local/bin/kado", "worker", "start"],
    home: "/Users/pat",
    logDir: "/Users/pat/.kado/logs",
    path: "/Users/pat/.local/bin:/opt/homebrew/bin:/usr/bin:/bin",
  };

  it("is a LaunchAgent on macOS, logging under ~/.kado/logs", async () => {
    const plist = launchAgentPlist(spec);
    expect(plist).toContain("<string>org.openhi.kado.worker</string>");
    expect(plist).toContain(
      "<string>/Users/pat/.local/bin/kado</string>\n    <string>worker</string>\n    <string>start</string>",
    );
    expect(plist).toContain(
      "<string>/Users/pat/.kado/logs/worker.log</string>",
    );
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>ExitTimeOut</key>\n  <integer>120</integer>");

    const dir = await mkdtemp(join(tmpdir(), "kado-svc-"));
    const calls: Array<string> = [];
    const service = new WorkerService({
      os: "darwin",
      file: join(dir, "org.openhi.kado.worker.plist"),
      uid: 501,
      run: (command, args) => {
        calls.push([command, ...args].join(" "));
        return { code: 0, output: "" };
      },
    });
    await service.write({ ...spec, logDir: join(dir, "logs") });
    expect(await readFile(service.file, "utf8")).toContain(
      "org.openhi.kado.worker",
    );
    service.start();
    expect(calls).toContain(`launchctl bootstrap gui/501 ${service.file}`);
  });

  it("is a systemd user unit on Linux", () => {
    const unit = systemdUnit({
      ...spec,
      program: ["/home/pat/.local/bin/kado", "worker", "start"],
    });
    expect(unit).toContain("ExecStart=/home/pat/.local/bin/kado worker start");
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("TimeoutStopSec=120");
    expect(unit).toContain(
      "StandardOutput=append:/Users/pat/.kado/logs/worker.log",
    );
    expect(unit).toContain("WantedBy=default.target");
    expect(serviceProgram({ claudeLogin: true })).toContain("--claude-login");
    expect(serviceProgram({ claudeLogin: false })).not.toContain(
      "--claude-login",
    );
    const claudePlist = launchAgentPlist({
      ...spec,
      program: [
        "/Users/pat/.local/bin/kado",
        "worker",
        "start",
        "--claude-login",
      ],
    });
    expect(claudePlist).toContain("<string>--claude-login</string>");
    expect(claudePlist).not.toContain("ANTHROPIC_API_KEY");
  });
});

describe("signing in and joining", () => {
  it("polls the sign-in until it's approved", async () => {
    const { server, url, state } = coordinator();
    const shown: Array<string> = [];
    const session = await signIn({
      url,
      machineName: "studio-mac",
      show: (code, link) => shown.push(`${code} ${link}`),
      sleep: async () => undefined,
    });
    expect(shown).toEqual([`BBBB-CCCC ${url}/v1/auth/device?code=BBBB-CCCC`]);
    expect(state.polls).toBe(3);
    expect(session).toEqual({
      url,
      token: "kus_test.session",
      login: "bob",
      expiresAt: "2026-12-11T00:00:00.000Z",
    });
    void server.stop(true);
  });

  it("waits on a join request and returns the credentials once approved", async () => {
    const { server, url, state } = coordinator();
    const client = new UserClient({
      url,
      token: "kus_test.session",
      login: "bob",
      expiresAt: "",
    });
    let waits = 0;
    const enrolled = await waitForApproval(client, "jrq_1", {
      sleep: async () => {
        if (++waits === 2) state.approved = true;
      },
    });
    expect(enrolled.workerId).toBe("wrk_1");
    void server.stop(true);
  });

  it("kado worker setup runs with flags only, and leaves a pending join for the worker to wait on", async () => {
    const { server, url, state } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    const bin = await fakeBin("opencode", "git", "gh", "docker");
    const child = spawn(
      process.execPath,
      [
        resolve(__dirname, "..", "src", "main.ts"),
        "worker",
        "setup",
        "--yes",
        "--no-service",
        "--name",
        "studio-mac",
        "--pool",
        "initech",
        "--local-model-url",
        `http://127.0.0.1:${models.port}/v1`,
        "--local-model",
        "gemma3:4b",
        "--sizes",
        "tiny,small",
        "--docker",
        join(bin, "docker"),
      ],
      {
        env: { ...process.env, KADO_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const code = await new Promise<number | null>((done) => {
      child.once("exit", done);
    });
    expect(out).toContain("asked initech's admins to approve");
    expect(out).toContain(`OK      containers: ${join(bin, "docker")}`);
    expect(code).toBe(0);
    expect(state.joins).toEqual([
      expect.objectContaining({
        pool: "initech",
        sizes: ["tiny", "small"],
        local: true,
        localModel: "gemma3:4b",
        machineName: "studio-mac",
      }),
    ]);
    expect(state.joins[0]).not.toHaveProperty("roles");
    const pending = await readPendingJoin(home);
    expect(pending?.requestId).toBe("jrq_1");
    expect(pending?.config.localAgent).toBe("opencode");
    expect(pending?.config.localModels).toEqual({
      opencode: {
        baseUrl: `http://127.0.0.1:${models.port}/v1`,
        model: "gemma3:4b",
      },
    });
    expect(pending?.config.coordinatorUrl).toBe(url);
    expect(pending?.config.tooling).toEqual(["browser"]);
    expect(pending?.config.container).toEqual({
      runtime: join(bin, "docker"),
    });
    void server.stop(true);
  }, 30_000);

  it("kado worker setup says clearly when there's no container runtime, and joins without a local model on --no-local", async () => {
    const { server, url, state } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    const bin = await fakeBin("git", "gh");
    const child = spawn(
      process.execPath,
      [
        resolve(__dirname, "..", "src", "main.ts"),
        "worker",
        "setup",
        "--yes",
        "--no-service",
        "--no-local",
        "--pool",
        "initech",
        "--docker",
        join(bin, "no-such-docker"),
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          KADO_HOME: home,
          PATH: `${bin}:/usr/bin:/bin`,
        },
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const code = await new Promise<number | null>((done) => {
      child.once("exit", done);
    });
    expect(code).toBe(0);
    expect(out).toContain("MISSING container runtime");
    expect(out).toContain("this computer takes no work");
    expect(state.joins).toEqual([
      expect.objectContaining({
        sizes: ["tiny", "small", "medium", "large"],
        local: false,
      }),
    ]);
    const pending = await readPendingJoin(home);
    expect(pending?.config.localModels).toBeUndefined();
    expect(pending?.config.tooling).toBeUndefined();
    void server.stop(true);
  }, 30_000);

  it("kado worker setup auto-pulls published worker and egress images when missing locally, and --no-pull skips pulling", async () => {
    const { server, url } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    const bin = await fakeBin("git", "gh");
    const pullLog = join(home, "pulls.log");
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh
if [ "$1" = "version" ]; then echo "28.1.1"; exit 0; fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  grep -Fxq "$3" "${pullLog}" 2>/dev/null && exit 0 || exit 1
fi
if [ "$1" = "pull" ]; then
  echo "$2" >> "${pullLog}"
  exit 0
fi
exit 0
`,
    );
    await chmod(join(bin, "docker"), 0o755);

    const runSetup = (extra: Array<string>) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const child = spawn(
          process.execPath,
          [
            resolve(__dirname, "..", "src", "main.ts"),
            "worker",
            "setup",
            "--yes",
            "--no-service",
            "--no-local",
            "--pool",
            "initech",
            "--docker",
            join(bin, "docker"),
            ...extra,
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              KADO_HOME: home,
              PATH: `${bin}:/usr/bin:/bin`,
            },
          },
        );
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.once("exit", (code) => done({ code, out }));
      });

    const pulled = await runSetup([]);
    expect(pulled.code).toBe(0);
    expect(pulled.out).toContain(`pulling: ${PUBLISHED_WORKER_IMAGE}`);
    expect(pulled.out).toContain(`pulled image ${PUBLISHED_WORKER_IMAGE}`);
    expect(pulled.out).toContain("pulled egress image");
    const pendingPulled = await readPendingJoin(home);
    expect(pendingPulled?.config.container).toEqual({
      runtime: join(bin, "docker"),
      image: PUBLISHED_WORKER_IMAGE,
      egress: {
        image: "ghcr.io/openhi-foundation/kado-egress:latest",
      },
    });

    await writeFile(pullLog, "");
    const skipped = await runSetup([
      "--no-pull",
      "--egress-image",
      "custom/egress:1",
    ]);
    expect(skipped.code).toBe(0);
    expect(skipped.out).toContain("MISSING image:");
    expect(skipped.out).toContain("MISSING egress image:");
    const pendingSkipped = await readPendingJoin(home);
    expect(pendingSkipped?.config.container).toEqual({
      runtime: join(bin, "docker"),
      egress: {
        image: "custom/egress:1",
      },
    });
    expect(await readHostSettings(home)).toEqual({ pull: false });

    // A later setup without the flag allows pulling again.
    expect((await runSetup([])).code).toBe(0);
    expect(await readHostSettings(home)).toEqual({ pull: true });
    void server.stop(true);
  }, 30_000);

  it("kado worker start pulls a missing image unless setup saved --no-pull", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    const dockerLog = join(home, "docker.log");
    const docker = join(home, "docker");
    await writeFile(
      docker,
      `#!/bin/sh
echo "$@" >> "${dockerLog}"
[ "$1" = "version" ] && echo "28.1.1" && exit 0
exit 1
`,
    );
    await chmod(docker, 0o755);
    await writeWorkerConfig(
      {
        coordinatorUrl: "https://kado.example",
        workerId: "wrk_1",
        token: "kwt_wrk_1.s",
        machineName: "laptop",
        repositories: {},
        container: { runtime: docker, egress: false },
      },
      home,
    );
    const start = async () => {
      await writeFile(dockerLog, "");
      const child = spawn(
        process.execPath,
        [
          resolve(__dirname, "..", "src", "main.ts"),
          "worker",
          "start",
          "--once",
        ],
        { env: { ...process.env, HOME: home, KADO_HOME: home } },
      );
      const code = await new Promise<number | null>((done) => {
        child.once("exit", done);
      });
      return { code, log: await readFile(dockerLog, "utf8") };
    };

    const allowed = await start();
    expect(allowed.code).toBe(1);
    expect(allowed.log).toContain(`pull ${PUBLISHED_WORKER_IMAGE}`);

    await writeHostSettings({ pull: false }, home);
    const blocked = await start();
    expect(blocked.code).toBe(1);
    expect(blocked.log).toContain("image inspect");
    expect(blocked.log).not.toContain("pull ");
    await rm(home, { recursive: true, force: true });
  }, 30_000);

  it("kado worker setup succeeds in Docker mode without host opencode, normalizes /v1 URL, persists --repo, and skips silent worker.env write on --no-service", async () => {
    const { server, url } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    const repoDir = await mkdtemp(join(tmpdir(), "kado-repo-"));
    spawnSync("git", ["init"], { cwd: repoDir });
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    // Deliberately omit `opencode` from PATH, and use real git from /usr/bin.
    const bin = await fakeBin("docker");
    const child = spawn(
      process.execPath,
      [
        resolve(__dirname, "..", "src", "main.ts"),
        "worker",
        "setup",
        "--yes",
        "--no-service",
        "--local",
        "--pool",
        "initech",
        "--local-model-url",
        `http://127.0.0.1:${models.port}`,
        "--local-model",
        "gemma3:4b",
        "--repo",
        `acme/app=${repoDir}`,
        "--docker",
        join(bin, "docker"),
      ],
      {
        env: {
          ...process.env,
          KADO_HOME: home,
          ANTHROPIC_API_KEY: "sk-ant-setup-test",
          PATH: `${bin}:/usr/bin:/bin`,
        },
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const code = await new Promise<number | null>((done) => {
      child.once("exit", done);
    });
    expect(code).toBe(0);
    expect(out).toContain("host agent CLIs not required");
    expect(out).not.toContain("sk-ant-setup-test");
    expect(out).not.toContain("saved model keys");
    const pending = await readPendingJoin(home);
    expect(pending?.config.localAgent).toBe("opencode");
    expect(pending?.config.localModels).toEqual({
      opencode: {
        baseUrl: `http://127.0.0.1:${models.port}/v1`,
        model: "gemma3:4b",
      },
    });
    expect(pending?.config.repositories).toEqual({
      "acme/app": { path: await realpath(repoDir) },
    });
    await expect(readFile(join(home, "worker.env"), "utf8")).rejects.toThrow();
    void server.stop(true);
  }, 30_000);

  it("probeServer sends Authorization header when apiKey is given and parses Ollama models[] format", async () => {
    const authServer = Bun.serve({
      port: 0,
      fetch: (request) => {
        if (request.headers.get("authorization") !== "Bearer secret-key") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({
          models: [{ name: "qwen3:14b" }, { model: "llama3.3:70b" }],
        });
      },
    });
    try {
      const noKey = await probeServer(
        "Authed",
        `http://127.0.0.1:${authServer.port}`,
      );
      expect(noKey?.models).toEqual([]);
      expect(noKey?.note).toContain("--api-key-env");

      const withKey = await probeServer(
        "Authed",
        `http://127.0.0.1:${authServer.port}`,
        fetch,
        1_500,
        "secret-key",
      );
      expect(withKey?.models).toEqual(["qwen3:14b", "llama3.3:70b"]);
      expect(withKey?.note).toBeUndefined();
    } finally {
      void authServer.stop(true);
    }
  });

  it("rerunning kado worker setup reuses pending join.json without filing a duplicate request and skips pool/size prompts when already enrolled", async () => {
    const { server, url, state } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    const bin = await fakeBin("docker");
    const runSetup = (extra: Array<string> = []) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const child = spawn(
          process.execPath,
          [
            resolve(__dirname, "..", "src", "main.ts"),
            "worker",
            "setup",
            "--yes",
            "--no-service",
            "--no-local",
            "--docker",
            join(bin, "docker"),
            ...extra,
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              KADO_HOME: home,
              PATH: `${bin}:/usr/bin:/bin`,
            },
          },
        );
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.once("exit", (code) => done({ code, out }));
      });

    const first = await runSetup(["--pool", "initech"]);
    expect(first.code).toBe(0);
    expect(state.joins).toHaveLength(1);

    // Local-only change reuses pending jrq_1 without filing a duplicate request.
    const second = await runSetup(["--tooling", "browser,figma"]);
    expect(second.code).toBe(0);
    expect(second.out).toContain("reusing pending request jrq_1");
    expect(state.joins).toHaveLength(1);
    const updatedPending = await readPendingJoin(home);
    expect(updatedPending?.config.tooling).toEqual(["browser", "figma"]);

    // Coordinator-side change (--sizes) submits a fresh request and reports canonical highest size.
    const resized = await runSetup(["--sizes", "large,small"]);
    expect(resized.code).toBe(0);
    expect(resized.out).toContain("up to large");
    expect(state.joins).toHaveLength(2);

    // Denied pending request can be retried cleanly instead of getting stuck.
    state.denied = true;
    const retried = await runSetup(["--pool", "initech"]);
    expect(retried.code).toBe(0);
    expect(retried.out).toContain("was denied; starting a fresh join request");
    expect(state.joins).toHaveLength(3);

    // Approved pending request saves credentials immediately and switches to already-enrolled.
    state.denied = false;
    state.approved = true;
    await writePendingJoin(
      {
        requestId: "jrq_1",
        pool: "initech",
        config: {
          coordinatorUrl: url,
          machineName: "approved-laptop",
          repositories: {},
        },
      },
      home,
    );
    const enrolledRun = await runSetup(["--name", "final-laptop"]);
    expect(enrolledRun.code).toBe(0);
    expect(enrolledRun.out).toContain(
      "was approved; saved credentials as wrk_1",
    );
    expect(enrolledRun.out).toContain("already enrolled as wrk_1");
    expect(await readPendingJoin(home)).toBeUndefined();
    const savedConfig = await readWorkerConfig(home);
    expect(savedConfig.workerId).toBe("wrk_1");
    expect(savedConfig.machineName).toBe("final-laptop");
    expect(state.joins).toHaveLength(3);
    void server.stop(true);
  }, 30_000);

  it("cancels cleanly when stdin is closed without --yes instead of enrolling with defaults", async () => {
    const { server, url, state } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    const bin = await fakeBin("docker");
    const child = spawn(
      process.execPath,
      [
        resolve(__dirname, "..", "src", "main.ts"),
        "worker",
        "setup",
        "--no-service",
        "--docker",
        join(bin, "docker"),
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          KADO_HOME: home,
          PATH: `${bin}:/usr/bin:/bin`,
        },
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    // Immediately close stdin without answering any prompts.
    child.stdin.end();
    const code = await new Promise<number | null>((done) => {
      child.once("exit", done);
    });
    expect(code).not.toBe(0);
    expect(out).toContain("nothing changed");
    expect(state.joins).toHaveLength(0);
    expect(await readPendingJoin(home)).toBeUndefined();
    void server.stop(true);
  }, 30_000);

  it("interactive setup shows explicit local-model choice, supports ? inline help, and explains maximum work sizes", async () => {
    const { server, url, state } = coordinator();
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await writeSession(
      {
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      },
      home,
    );
    const bin = await fakeBin("docker");
    const child = spawn(
      process.execPath,
      [
        resolve(__dirname, "..", "src", "main.ts"),
        "worker",
        "setup",
        "--no-service",
        "--docker",
        join(bin, "docker"),
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          KADO_HOME: home,
          PATH: `${bin}:/usr/bin:/bin`,
        },
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    // Answers: 1 (no local model), "?" (inline sizes guide), "medium" (max size -> tiny,small,medium), "y" (go ahead)
    child.stdin.write("1\n?\nmedium\ny\n");
    child.stdin.end();
    const code = await new Promise<number | null>((done) => {
      child.once("exit", done);
    });
    expect(code).toBe(0);
    expect(out).toContain("01 // Account");
    expect(out).toContain("02 // Container runtime");
    expect(out).toContain("03 // Models");
    expect(out).toContain("04 // Pool & work size");
    expect(out).toContain("05 // Review");
    expect(out).toContain("Worker configuration");
    expect(out).toContain("How should this computer run models?");
    expect(out).toContain(
      "Work sizes (picking a maximum size covers all smaller sizes up to it):",
    );
    expect(out).toContain("Recommendations:");
    expect(out).toContain("Maximum work size this computer should run");
    expect(out).toContain("Next steps:");
    expect(state.joins).toEqual([
      expect.objectContaining({
        sizes: ["tiny", "small", "medium"],
        local: false,
      }),
    ]);
    void server.stop(true);
  }, 30_000);

  it("renders built-in CLI guides for every topic and rejects unknown topics", () => {
    const index = renderGuide();
    expect(index).toContain("kado guide quickstart");
    expect(index).toContain("kado guide sizes");
    expect(index).toContain("kado guide models");
    expect(index).toContain("kado guide containers");
    expect(index).toContain("kado guide credentials");
    expect(renderGuide("sizes")).toContain("tiny");
    expect(renderGuide("sizes")).toContain("huge");
    expect(renderGuide("models")).toContain("Ollama (11434)");
    expect(renderGuide("containers")).toContain(PUBLISHED_WORKER_IMAGE);
    expect(() => renderGuide("nope")).toThrow(/unknown guide topic/);
  });

  it("guides Windows users through foreground setup with PowerShell credentials", () => {
    const ui = createCliUi({ mode: "none", unicode: false, columns: 120 });
    const quickstart = renderGuide("quickstart", ui, "win32");
    expect(quickstart).toContain("kado worker start");
    expect(quickstart).toContain("keep this window open");
    expect(quickstart).not.toContain("login service");
    const containers = renderGuide("containers", ui, "win32");
    expect(containers).toContain("Linux container mode");
    expect(containers).not.toContain("OrbStack");
    const credentials = renderGuide("credentials", ui, "win32");
    expect(credentials).toContain("PowerShell 5.1+");
    expect(credentials).toContain("$env:CLAUDE_CODE_OAUTH_TOKEN");
    expect(credentials).not.toContain("service");
    expect(credentials).not.toContain("worker.env");
  });

  it("keeps login service and shell guidance on macOS and Linux", () => {
    const ui = createCliUi({ mode: "none", unicode: false, columns: 120 });
    for (const os of ["darwin", "linux"] as const) {
      expect(renderGuide("quickstart", ui, os)).toContain("login service");
      const credentials = renderGuide("credentials", ui, os);
      expect(credentials).toContain("worker.env");
      expect(credentials).toContain("kado worker service clear-keys");
      expect(credentials).toContain("export CLAUDE_CODE_OAUTH_TOKEN");
    }
  });
});
