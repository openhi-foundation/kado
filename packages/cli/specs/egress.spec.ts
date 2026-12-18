import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { writeWorkerConfig, type WorkerConfig } from "@kado/worker";
import { describe, expect, it } from "bun:test";
import {
  egressSidecarPlan,
  egressSidecarSettings,
  proxyUrlWith,
  resolveMissingEgressImage,
  hostPorts,
  sidecarRules,
  followEgressProxy,
  startEgress,
  startEgressSidecar,
  type CloudEnvironment,
} from "../src";
import { laptopWorkerLaunch } from "../src/laptop";

describe("the pool's proxy URL", () => {
  it("carries the pool's credentials, encoded", () => {
    expect(
      proxyUrlWith("http://proxy.kado-egress.internal:3128", {
        user: "pool-acme",
        password: "a/b:c",
      }),
    ).toBe("http://pool-acme:a%2Fb%3Ac@proxy.kado-egress.internal:3128");
    expect(proxyUrlWith("http://p:3128", undefined)).toBe("http://p:3128");
  });
});

describe("starting a cloud worker with an egress proxy", () => {
  const environment: CloudEnvironment = {
    coordinatorUrl: "https://kado",
    tokenSecretArn: "arn:secret",
    egressProxy: "http://proxy.internal:3128",
    noProxy:
      "169.254.170.2,secretsmanager.us-east-1.amazonaws.com,bedrock-runtime.us-east-1.amazonaws.com",
    egressEnforce: true,
  };
  const secret = {
    SecretString: JSON.stringify({
      slots: { "1": { workerId: "wrk_1", token: "t1" } },
      proxy: { user: "pool-acme", password: "pw" },
    }),
  };

  it("reads its identity straight from Secrets Manager, then uses the pool's credentials everywhere", async () => {
    const env: NodeJS.ProcessEnv = {};
    const { identity, proxyUrl } = await startEgress({
      environment,
      slot: 1,
      env,
      client: {
        send: async () => secret,
      } as unknown as SecretsManagerClient,
    });
    expect(identity).toMatchObject({ workerId: "wrk_1", token: "t1" });
    expect(proxyUrl).toBe("http://pool-acme:pw@proxy.internal:3128");
    for (const name of [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
    ]) {
      expect(env[name]).toBe(proxyUrl);
    }
    // The AWS endpoints are reached around the proxy.
    expect(env.NO_PROXY?.split(",")).toEqual([
      "localhost",
      "127.0.0.1",
      "::1",
      "169.254.170.2",
      "secretsmanager.us-east-1.amazonaws.com",
      "bedrock-runtime.us-east-1.amazonaws.com",
    ]);
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it("enforcing, sends the coordinator through the proxy and never goes around it", async () => {
    const env: NodeJS.ProcessEnv = {};
    let probed = 0;
    const { stop } = await startEgress({
      environment,
      slot: 1,
      env,
      reachable: async () => {
        probed++;
        return false;
      },
      client: {
        send: async () => secret,
      } as unknown as SecretsManagerClient,
    });
    expect(stop).toBeUndefined();
    expect(probed).toBe(0);
    expect(env.HTTPS_PROXY).toBe("http://pool-acme:pw@proxy.internal:3128");
    expect(env.NO_PROXY?.split(",")).not.toContain("kado");
  });

  it("logging only, reaches the coordinator around the proxy and goes direct while Squid is down", async () => {
    const env: NodeJS.ProcessEnv = {};
    let up = false;
    const lines: Array<string> = [];
    const { proxyUrl, stop } = await startEgress({
      environment: { ...environment, egressEnforce: false },
      slot: 1,
      env,
      reachable: async () => up,
      log: (line) => lines.push(line),
      client: {
        send: async () => secret,
      } as unknown as SecretsManagerClient,
    });
    stop?.();
    // The worker's own heartbeats and claims never depend on Squid.
    expect(env.NO_PROXY?.split(",")).toContain("kado");
    // Squid didn't answer at start: tools go direct.
    for (const name of [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
    ]) {
      expect(env[name]).toBeUndefined();
    }
    expect(proxyUrl).toBe("http://pool-acme:pw@proxy.internal:3128");
    expect(lines.join("\n")).toContain("going direct");
  });

  it("logging only, follows the proxy going down and coming back mid-run", async () => {
    const env: NodeJS.ProcessEnv = {};
    let up = true;
    const url = "http://pool-acme:pw@proxy.internal:3128";
    const { check, stop } = await followEgressProxy({
      url,
      env,
      reachable: async () => up,
      everyMs: 60_000,
    });
    stop();
    expect(env.HTTPS_PROXY).toBe(url);
    up = false;
    await check();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.http_proxy).toBeUndefined();
    up = true;
    await check();
    expect(env.HTTPS_PROXY).toBe(url);
    expect(env.http_proxy).toBe(url);
  });

  it("changes nothing without a proxy", async () => {
    const env: NodeJS.ProcessEnv = {};
    const { proxyUrl } = await startEgress({
      environment: {
        coordinatorUrl: "https://kado",
        tokenSecretArn: "arn:secret",
      },
      slot: 1,
      env,
      client: {
        send: async () => secret,
      } as unknown as SecretsManagerClient,
    });
    expect(proxyUrl).toBeUndefined();
    expect(env).toEqual({});
  });
});

describe("a laptop's egress proxy sidecar", () => {
  const config: WorkerConfig = {
    coordinatorUrl: "https://kado",
    workerId: "wrk_1",
    token: "not-a-token",
    machineName: "laptop",
    repositories: { "Acme/app": {}, "acme/lib": {}, "globex/site": {} },
  };

  it("is on unless the config names its own proxy or turns it off", () => {
    expect(egressSidecarSettings(config)).toEqual({
      enforce: false,
      image: "kado-egress:local",
    });
    expect(
      egressSidecarSettings({
        ...config,
        container: { egress: { enforce: true, image: "squid:mine" } },
      }),
    ).toEqual({ enforce: true, image: "squid:mine" });
    expect(
      egressSidecarSettings({ ...config, container: { egress: false } }),
    ).toBeUndefined();
    expect(
      egressSidecarSettings({
        ...config,
        container: { proxy: { url: "http://squid:3128" } },
      }),
    ).toBeUndefined();
    expect(egressSidecarSettings(config, { disable: true })).toBeUndefined();
    expect(() =>
      egressSidecarSettings(
        { ...config, container: { egress: { enforce: true } } },
        { disable: true },
      ),
    ).toThrow(/--no-egress cannot be used/);
  });

  it("fails closed when enforced egress image is missing and warns loudly when unenforced", () => {
    const enforced = resolveMissingEgressImage({
      image: "kado-egress:local",
      enforce: true,
    });
    expect(enforced.action).toBe("throw");
    expect(enforced.message).toContain("enforced");

    const unenforced = resolveMissingEgressImage({
      image: "kado-egress:local",
      enforce: false,
    });
    expect(unenforced.action).toBe("warn");
    expect(unenforced.message).toContain("WARNING:");
    expect(unenforced.message).toContain("--no-egress");
  });

  it("kado worker start fails closed via CLI when enforced egress image is missing and never launches worker container", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-egress-cli-"));
    const prevHome = process.env.KADO_HOME;
    process.env.KADO_HOME = home;
    try {
      const dockerLog = join(home, "docker.log");
      const dockerBin = join(home, "docker");
      await writeFile(
        dockerBin,
        `#!/bin/sh
echo "$@" >> "${dockerLog}"
if [ "$1" = "version" ]; then echo "28.1.1"; exit 0; fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ] && [ "$3" = "kado-worker:local" ]; then exit 0; fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then exit 1; fi
if [ "$1" = "pull" ]; then echo "pull denied" >&2; exit 1; fi
exit 0
`,
      );
      await chmod(dockerBin, 0o755);
      await writeWorkerConfig({
        coordinatorUrl: "https://kado.example",
        workerId: "wrk_1",
        token: "kwt_wrk_1.s",
        machineName: "laptop",
        repositories: {},
        container: {
          runtime: dockerBin,
          egress: { enforce: true },
        },
      });
      const child = spawn(
        process.execPath,
        [
          resolve(__dirname, "..", "src", "main.ts"),
          "worker",
          "start",
          "--once",
        ],
        { env: { ...process.env, KADO_HOME: home } },
      );
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
      const code = await new Promise<number | null>((done) => {
        child.once("exit", done);
      });
      expect(code).toBe(1);
      expect(out).toContain("egress proxy is enforced");
      const log = await readFile(dockerLog, "utf8");
      expect(log).not.toContain("run");
    } finally {
      if (prevHome === undefined) delete process.env.KADO_HOME;
      else process.env.KADO_HOME = prevHome;
    }
  }, 30_000);

  it("puts an enforcing worker on an internal network whose only way out is the sidecar", () => {
    const plan = egressSidecarPlan({
      workerId: "wrk_1",
      dir: "/Users/me/.kado/egress",
      image: "kado-egress:local",
      enforce: true,
    });
    expect(plan.commands).toEqual([
      ["rm", "-f", "kado-egress-wrk_1"],
      ["network", "create", "--internal", "kado-egress-wrk_1-enforced"],
      [
        "run",
        "-d",
        "--restart",
        "unless-stopped",
        "--name",
        "kado-egress-wrk_1",
        "--add-host=host.docker.internal:host-gateway",
        "-e",
        "KADO_EGRESS_DIR=/kado-egress",
        "-e",
        "KADO_EGRESS_ENFORCE=1",
        "-v",
        "/Users/me/.kado/egress:/kado-egress:ro",
        "kado-egress:local",
      ],
      ["network", "connect", "kado-egress-wrk_1-enforced", "kado-egress-wrk_1"],
    ]);
    expect(plan.proxy).toEqual({
      url: "http://kado-egress-wrk_1:3128",
      network: "kado-egress-wrk_1-enforced",
      hostThroughProxy: true,
      enforce: true,
    });
    const logging = egressSidecarPlan({
      workerId: "wrk_1",
      dir: "/d",
      image: "kado-egress:local",
      enforce: false,
    });
    expect(logging.commands[1]).toEqual([
      "network",
      "create",
      "kado-egress-wrk_1",
    ]);
    expect(logging.proxy.hostThroughProxy).toBe(false);
    expect(logging.proxy.enforce).toBe(false);
  });

  it("sends the host's model server through the sidecar when enforcing", () => {
    const launch = laptopWorkerLaunch({
      config,
      check: {
        runtime: "docker",
        status: { available: true, runtime: "docker" },
        image: "kado-worker:local",
        imagePresent: true,
        hints: [],
      },
      home: "/Users/me/.kado",
      env: {},
      proxy: egressSidecarPlan({
        workerId: "wrk_1",
        dir: "/d",
        image: "kado-egress:local",
        enforce: true,
      }).proxy,
    });
    expect(launch.argv).toContain("NO_PROXY=127.0.0.1,localhost");
    expect(launch.argv).toContain("HTTPS_PROXY=http://kado-egress-wrk_1:3128");
    expect(launch.argv).toContain("kado-egress-wrk_1-enforced");
    // The worker's guard follows the sidecar.
    expect(launch.argv).toContain("KADO_EGRESS_ENFORCE=1");
    // Without local model/coordinator ports, no host ports are exposed.
    expect(sidecarRules(["github.com"], true)).not.toContain("kado_local");
  });

  it("lets the worker reach only its own services on the host", () => {
    const ports = hostPorts({
      ...config,
      coordinatorUrl: "http://localhost:8787",
      localModels: {
        codex: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen" },
        claude: { baseUrl: "https://models.example.com/v1", model: "x" },
      },
    } as WorkerConfig);
    expect(ports).toEqual([8787, 11434]);
    const rules = sidecarRules(["github.com"], true, ports);
    expect(rules).toContain("acl kado_local_ports port 8787 11434");
    expect(rules).toContain("http_access allow kado_local kado_local_ports");
    expect(rules).not.toMatch(/http_access allow kado_local$/m);
  });

  it("starts with the Kado org's list for the repositories' owners, and stops", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-egress-"));
    const ran: Array<ReadonlyArray<string>> = [];
    const owners: Array<ReadonlyArray<string>> = [];
    const sidecar = await startEgressSidecar({
      runtime: "docker",
      config,
      home,
      enforce: true,
      image: "kado-egress:local",
      fetchHosts: async (o) => {
        owners.push(o);
        return ["github.com", "qa.acme.example"];
      },
      exec: async (_bin, argv) => {
        ran.push(argv);
        if (argv[0] === "network" && argv[1] === "create") {
          throw new Error(
            "network with name kado-egress-wrk_1-enforced already exists",
          );
        }
        return "";
      },
    });
    expect(owners[0]).toEqual(["acme", "globex"]);
    const rules = await readFile(join(home, "egress", "rules.conf"), "utf8");
    expect(rules).toContain("^qa\\.acme\\.example$");
    expect(rules).toContain("http_access deny all");
    expect(sidecar.proxy?.url).toBe("http://kado-egress-wrk_1:3128");
    await sidecar.stop();
    expect(ran.at(-1)).toEqual(["rm", "-f", "kado-egress-wrk_1"]);
  });

  it("logging only, starts on the base list when the Kado org's can't be fetched", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-egress-"));
    const lines: Array<string> = [];
    let fetches = 0;
    const sidecar = await startEgressSidecar({
      runtime: "docker",
      config,
      home,
      enforce: false,
      image: "kado-egress:local",
      fetchHosts: async () => {
        fetches++;
        throw new Error("coordinator unreachable");
      },
      exec: async () => "",
      log: (line) => lines.push(line),
    });
    expect(fetches).toBe(1);
    expect(sidecar.proxy?.enforce).toBe(false);
    const rules = await readFile(join(home, "egress", "rules.conf"), "utf8");
    expect(rules).toContain("^github\\.com$");
    expect(lines.join("\n")).toContain("base list");
    await sidecar.stop();
  });

  it("enforcing, refuses to start without the Kado org's list", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-egress-"));
    await expect(
      startEgressSidecar({
        runtime: "docker",
        config,
        home,
        enforce: true,
        image: "kado-egress:local",
        fetchHosts: async () => {
          throw new Error("coordinator unreachable");
        },
        exec: async () => "",
      }),
    ).rejects.toThrow(/coordinator unreachable/);
  });

  it("logging only, lets the worker go without a sidecar that won't start", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-egress-"));
    const ran: Array<ReadonlyArray<string>> = [];
    const lines: Array<string> = [];
    const sidecar = await startEgressSidecar({
      runtime: "docker",
      config,
      home,
      enforce: false,
      image: "kado-egress:local",
      fetchHosts: async () => ["github.com"],
      exec: async (_bin, argv) => {
        ran.push(argv);
        if (argv[0] === "run") throw new Error("port is already allocated");
        return "";
      },
      log: (line) => lines.push(line),
    });
    expect(sidecar.proxy).toBeUndefined();
    expect(lines.join("\n")).toContain("goes without it");
    // Nothing half-started is left behind.
    expect(ran.at(-1)).toEqual(["rm", "-f", "kado-egress-wrk_1"]);
    await expect(
      startEgressSidecar({
        runtime: "docker",
        config,
        home,
        enforce: true,
        image: "kado-egress:local",
        fetchHosts: async () => ["github.com"],
        exec: async (_bin, argv) => {
          if (argv[0] === "run") throw new Error("port is already allocated");
          return "";
        },
      }),
    ).rejects.toThrow(/could not start/);
  });
});
