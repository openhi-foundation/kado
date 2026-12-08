import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  checkContainerRuntime,
  checkTools,
  defaultSizes,
  detectTooling,
  dockerSockets,
  findAgents,
  findModelServers,
  launchAgentPlist,
  parseTooling,
  pickLocalAgent,
  readPendingJoin,
  signIn,
  systemdUnit,
  UserClient,
  waitForApproval,
  WorkerService,
  workerConfigFor,
} from "../src";

/** A fake installation: device sign-in, pools and joining, as the routes answer. */
const coordinator = () => {
  const state = { polls: 0, approved: false, joins: [] as Array<unknown> };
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
        case "POST /v1/me/workers":
          state.joins.push(await request.json());
          return json({ status: "pending", requestId: "jrq_1" });
        case "GET /v1/me/join-requests/jrq_1":
          return json(
            state.approved
              ? {
                  status: "enrolled",
                  workerId: "wrk_1",
                  token: "kwt_wrk_1.s",
                  pool: "initech",
                  sizes: ["small"],
                  local: true,
                }
              : { status: "pending", requestId: "jrq_1" },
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

  it("finds installed agents and picks OpenCode for a local model", async () => {
    const path = await fakeBin("opencode", "claude");
    const agents = await findAgents(path);
    expect(agents.map((a) => a.id)).toEqual(["opencode", "claude"]);
    expect(pickLocalAgent(agents)).toBe("opencode");
    expect(
      pickLocalAgent(agents.filter((a) => a.id !== "opencode")),
    ).toBeUndefined();
  });

  it("says how to install git and gh when missing", async () => {
    const checks = await checkTools("darwin", await fakeBin("git"));
    expect(checks).toEqual([
      { tool: "git", found: true },
      { tool: "gh", found: false, hint: "brew install gh" },
    ]);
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
    expect(found.runtime).toBe(join(home, ".orbstack", "bin", "docker"));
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
    expect(socket.socket).toBe(join(home, ".orbstack", "run", "docker.sock"));
    expect(socket.hints[0]).toContain("brew install docker");

    const down = await checkContainerRuntime({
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
});

describe("sizes", () => {
  it("are small on a local model, and small to large without one", () => {
    expect(defaultSizes(true)).toEqual(["small"]);
    expect(defaultSizes(false)).toEqual(["small", "medium", "large"]);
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
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "session.json"),
      JSON.stringify({
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      }),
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
    const code = await new Promise<number | null>((done) =>
      child.once("exit", done),
    );
    expect(out).toContain("asked initech's admins to approve");
    expect(out).toContain(`ok   containers: ${join(bin, "docker")}`);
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
    await writeFile(
      join(home, "session.json"),
      JSON.stringify({
        url,
        token: "kus_test.session",
        login: "bob",
        expiresAt: "2026-12-11T00:00:00.000Z",
      }),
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
    const code = await new Promise<number | null>((done) =>
      child.once("exit", done),
    );
    expect(code).toBe(0);
    expect(out).toContain("MISSING container runtime");
    expect(out).toContain("this computer takes no work");
    expect(state.joins).toEqual([
      expect.objectContaining({
        sizes: ["small", "medium", "large"],
        local: false,
      }),
    ]);
    const pending = await readPendingJoin(home);
    expect(pending?.config.localModels).toBeUndefined();
    expect(pending?.config.tooling).toBeUndefined();
    void server.stop(true);
  }, 30_000);
});
