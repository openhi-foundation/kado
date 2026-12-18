import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertOwnerOnlyMode,
  inContainerConfig,
  workerConfigPath,
  writeWorkerConfig,
} from "@kado/worker";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { workerEnvPath } from "../src/claude-login";
import { ensureLaptopDecoyKey, laptopWorkerLaunch } from "../src/laptop";
import { WorkerService } from "../src/service";
import { writeSession } from "../src/session";
import { checkContainerRuntime, workerConfigFor } from "../src/setup";

describe("Windows foreground workers", () => {
  let home: string;
  const base = {
    coordinatorUrl: "https://kado.example",
    machineName: "desktop",
    workerId: "wrk_1",
    token: "test-token",
    repositories: {},
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "Kado test "));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("finds docker.exe on quoted Windows PATH entries and keeps host paths in single arguments", async () => {
    const docker = join(home, "docker.exe");
    const options = { os: "win32" as const, path: `;"${home}"` };
    const missing = await checkContainerRuntime(options);
    expect(missing.status.available).toBe(false);
    expect(missing.hints[0]).toContain("Hyper-V");
    await writeFile(docker, "", { mode: 0o755 });
    const check = await checkContainerRuntime({
      ...options,
      check: async () => ({ available: true }),
      inspect: async () => true,
    });
    const clone = "D:\\Project files\\app";
    const config = { ...base, repositories: { app: { path: clone } } };
    const launch = laptopWorkerLaunch({
      config,
      check,
      home: "C:\\Users\\Pat Smith\\.kado",
      env: { OPENAI_API_KEY: "test-secret" },
    });
    expect(launch.runtime).toBe(docker);
    expect(launch.argv).toContain(
      "C:\\Users\\Pat Smith\\.kado:/home/node/.kado",
    );
    const target = inContainerConfig(config).repositories.app.path;
    expect(target).toMatch(/^\/home\/node\/clones\/[\da-f]{12}-app$/);
    expect(launch.argv).toContain(`${clone}:${target}:ro`);
    expect(launch.argv).toContain("OPENAI_API_KEY");
    expect(launch.argv.join(" ")).not.toContain("test-secret");
  });

  it("uses a Linux path for the local model lock", () => {
    const answers = {
      ...base,
      localAgent: "opencode",
      localModel: { model: "test", baseUrl: "http://localhost:11434/v1" },
      acceleratorLock: true,
    };
    expect(workerConfigFor(answers, undefined, "win32").accelerator).toEqual({
      lock: "/home/node/.kado/accelerator.lock",
    });
    expect(() =>
      workerConfigFor(
        { ...answers, acceleratorLock: "C:\\lock" },
        undefined,
        "win32",
      ),
    ).toThrow(/Linux path/);
  });

  it("never touches systemd or LaunchAgents on Windows", async () => {
    const service = new WorkerService({
      os: "win32",
      run: () => {
        throw new Error("unexpected service command");
      },
    });
    expect(service.restartIfRunning()).toBe(false);
    expect(() => service.start()).toThrow(/kado worker start/);
    expect(() => service.stop()).toThrow(/kado worker start/);
    expect(() => service.status()).toThrow(/kado worker start/);
    await expect(service.uninstall()).rejects.toThrow(/kado worker start/);
  });

  it("checks the Docker server OS and starts a foreground worker without saving shell keys", async () => {
    // Use a native stand-in for docker.exe so Windows CI exercises process
    // creation and argument quoting without a shell or a running daemon.
    const runtime = join(home, "docker.exe");
    const source = join(home, "docker.js");
    await writeFile(
      source,
      `
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
const home = dirname(process.execPath);
if (args[0] === "version") {
  const os = existsSync(join(home, "linux")) ? "linux" : "windows";
  console.log(args[2] === "{{.Server.Os}} {{.Server.Version}}" ? os + " 28.0" : "28.0");
} else if (args[0] === "run") {
  if (process.env.OPENAI_API_KEY !== "test-secret") process.exit(1);
  for (const arg of args) console.log(arg);
} else if (args[0] !== "image" || args[1] !== "inspect") process.exit(1);
`,
    );
    execFileSync(process.execPath, [
      "build",
      "--compile",
      source,
      "--outfile",
      runtime,
    ]);
    const probe = () => checkContainerRuntime({ runtime, os: "win32" });
    const windows = await probe();
    expect(windows.status.available).toBe(false);
    expect(windows.status.detail).toContain("Linux containers");
    expect(windows.imagePresent).toBeUndefined();
    await writeFile(join(home, "linux"), "");
    const linux = await probe();
    expect(linux.status.version).toBe("28.0");
    expect(linux.imagePresent).toBe(true);

    await writeSession(
      {
        url: base.coordinatorUrl,
        login: "pat",
        token: "test-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
      home,
    );
    await writeWorkerConfig(base, home);
    const worker = (...args: string[]) =>
      execFileSync(
        process.execPath,
        [join(__dirname, "..", "src", "main.ts"), "worker", ...args],
        {
          env: {
            ...process.env,
            KADO_HOME: home,
            OPENAI_API_KEY: "test-secret",
          },
          encoding: "utf8",
          stdio: "pipe",
          timeout: 30_000,
        },
      );
    const output = worker(
      "setup",
      "--yes",
      "--no-local",
      "--no-pull",
      "--no-egress",
      "--docker",
      runtime,
      ...(process.platform === "win32" ? [] : ["--no-service"]),
    );
    expect(output).toContain("kado worker start");
    expect(output).not.toContain("test-secret");
    if (process.platform === "win32") {
      expect(output).toContain("foreground only");
      expect(() => worker("service", "install")).toThrow(/kado worker start/);
    }
    expect(existsSync(workerEnvPath(home))).toBe(false);
    await assertOwnerOnlyMode(workerConfigPath(home));
    const args = worker("start", "--once").split(/\r?\n/);
    expect(args).toContain(`${home}:/home/node/.kado`);
    expect(args).toContain("OPENAI_API_KEY");
    expect(args).toContain("--once");
    expect(args.join(" ")).not.toContain("test-secret");
    const key = ensureLaptopDecoyKey(home, {});
    expect(ensureLaptopDecoyKey(home, {})).toBe(key);
    await assertOwnerOnlyMode(join(home, "decoy-key"));
  });
});
