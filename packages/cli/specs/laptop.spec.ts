import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECOY_KEY_ENV, MIN_DECOY_KEY_BYTES } from "@kado/protocol";
import {
  containerClonePath,
  inContainerConfig,
  laptopKeyNames,
  type WorkerConfig,
} from "@kado/worker";
import { describe, expect, it } from "bun:test";
import {
  laptopModelCredentials,
  mergeWorkerEnv,
  readClaudeLogin,
  readWorkerEnv,
  removeWorkerEnvKeys,
  writeWorkerEnv,
} from "../src/claude-login";
import { readServiceInstallConfig } from "../src/commands";
import { ensureLaptopDecoyKey, laptopWorkerLaunch } from "../src/laptop";
import { writePendingJoin } from "../src/session";
import type { ContainerCheck } from "../src/setup";

const config: WorkerConfig = {
  coordinatorUrl: "https://kado",
  workerId: "wrk_1",
  token: "not-a-token",
  machineName: "laptop",
  repositories: {
    "acme/app": { path: "/Users/me/code/app" },
    "acme/lib": {},
  },
};

const ready: ContainerCheck = {
  runtime: "/opt/homebrew/bin/docker",
  status: { available: true, runtime: "docker", version: "28.0" },
  image: "kado-worker:local",
  imagePresent: true,
  hints: [],
};

describe("a laptop's worker", () => {
  it("refuses to run agents on the host without a container runtime", () => {
    expect(() =>
      laptopWorkerLaunch({
        config,
        check: {
          status: { available: false, detail: "no docker command" },
          image: "kado-worker:local",
          hints: ["install OrbStack"],
        },
        home: "/Users/me/.kado",
      }),
    ).toThrow(/only inside its worker container.*install OrbStack/);
  });

  it("refuses without Kado's image, or with containers turned off", () => {
    expect(() =>
      laptopWorkerLaunch({
        config,
        check: { ...ready, imagePresent: false, hints: ["build it"] },
        home: "/Users/me/.kado",
      }),
    ).toThrow(/image kado-worker:local isn't here.*build it/);
    expect(() =>
      laptopWorkerLaunch({
        config: { ...config, container: false },
        check: ready,
        home: "/Users/me/.kado",
      }),
    ).toThrow(/"container": false/);
  });

  it("runs in Kado's image with only its state, a work volume and read-only clones mounted, and keys by name", () => {
    const launch = laptopWorkerLaunch({
      config: {
        ...config,
        container: {
          proxy: { url: "http://squid:3128", network: "kado-egress" },
        },
      },
      check: ready,
      home: "/Users/me/.kado",
      env: { ANTHROPIC_API_KEY: "mine", HOME: "/Users/me", AWS_PROFILE: "x" },
      once: true,
    });
    expect(launch.runtime).toBe("/opt/homebrew/bin/docker");
    const mounts = launch.argv.flatMap((arg, i) =>
      launch.argv[i - 1] === "-v" ? [arg] : [],
    );
    expect(mounts).toEqual([
      "/Users/me/.kado:/home/node/.kado",
      "kado-worker-wrk_1-work:/work",
      `/Users/me/code/app:${containerClonePath("/Users/me/code/app")}:ro`,
    ]);
    // Under the worker's own home, which the agent user can't enter, and
    // never at a path the agent could guess from the host.
    expect(containerClonePath("/Users/me/code/app")).toMatch(
      /^\/home\/node\/clones\/[0-9a-f]{12}-app$/,
    );
    expect(mounts.join(" ")).not.toContain(":/Users/me/code/app");
    const env = launch.argv.flatMap((arg, i) =>
      launch.argv[i - 1] === "-e" ? [arg] : [],
    );
    // The key goes by name: its value never reaches the command line.
    expect(env).toEqual([
      "ANTHROPIC_API_KEY",
      "HTTPS_PROXY=http://squid:3128",
      "HTTP_PROXY=http://squid:3128",
      "NO_PROXY=127.0.0.1,localhost,host.docker.internal",
    ]);
    expect(launch.argv.join(" ")).not.toContain("mine");
    expect(launch.argv).toContain("kado-egress");
    expect(launch.argv.slice(-7)).toEqual([
      "--entrypoint",
      "bun",
      "kado-worker:local",
      "/app/packages/cli/lib/main.js",
      "worker",
      "start",
      "--once",
    ]);
  });

  it("forwards KADO_DECOY_KEY by name when set, never placing its value on argv", () => {
    const decoyKey = "d".repeat(MIN_DECOY_KEY_BYTES);
    const launch = laptopWorkerLaunch({
      config,
      check: ready,
      home: "/Users/me/.kado",
      env: { [DECOY_KEY_ENV]: decoyKey },
    });
    const env = launch.argv.flatMap((arg, i) =>
      launch.argv[i - 1] === "-e" ? [arg] : [],
    );
    expect(env).toContain(DECOY_KEY_ENV);
    expect(launch.argv.join(" ")).not.toContain(decoyKey);
  });

  it("generates and persists a 0600 decoy key in home when unset, and reuses it", () => {
    const dir = mkdtempSync(join(tmpdir(), "kado-laptop-decoy-"));
    try {
      const first = ensureLaptopDecoyKey(dir, {});
      expect(Buffer.byteLength(first)).toBeGreaterThanOrEqual(
        MIN_DECOY_KEY_BYTES,
      );
      const keyPath = join(dir, "decoy-key");
      expect(readFileSync(keyPath, "utf8").trim()).toBe(first);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      expect(ensureLaptopDecoyKey(dir, {})).toBe(first);

      const override = "e".repeat(MIN_DECOY_KEY_BYTES);
      expect(ensureLaptopDecoyKey(dir, { [DECOY_KEY_ENV]: override })).toBe(
        override,
      );
      expect(() =>
        ensureLaptopDecoyKey(dir, { [DECOY_KEY_ENV]: "too-short" }),
      ).toThrow(DECOY_KEY_ENV);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a laptop's clones inside the worker container", () => {
  it("are found where the launcher mounted them", () => {
    const inside = inContainerConfig(config);
    expect(inside.repositories["acme/app"].path).toBe(
      containerClonePath("/Users/me/code/app"),
    );
    expect(inside.repositories["acme/lib"]).toEqual({});
    // Two clones with one folder name don't share a mount.
    expect(containerClonePath("/a/app")).not.toBe(containerClonePath("/b/app"));
  });
});

describe("a laptop's Claude subscription", () => {
  const login = JSON.stringify({
    claudeAiOauth: {
      accessToken: "oauth-access-placeholder",
      refreshToken: "oauth-refresh-placeholder",
      expiresAt: 1_000_000 + 90 * 60_000,
    },
  });

  it("reads claude login from the Keychain on a Mac and the credentials file elsewhere", async () => {
    expect(
      await readClaudeLogin({
        os: "darwin",
        home: "/Users/me",
        keychain: async () => `${login}\n`,
        readText: async () => {
          throw new Error("no file");
        },
      }),
    ).toEqual({
      accessToken: "oauth-access-placeholder",
      expiresAt: 1_000_000 + 90 * 60_000,
    });
    const read: Array<string> = [];
    expect(
      await readClaudeLogin({
        os: "linux",
        home: "/home/me",
        readText: async (path) => {
          read.push(path);
          return login;
        },
      }),
    ).toMatchObject({ accessToken: "oauth-access-placeholder" });
    expect(read).toEqual(["/home/me/.claude/.credentials.json"]);
    expect(
      await readClaudeLogin({
        os: "linux",
        home: "/home/me",
        readText: async () => "{}",
      }),
    ).toBeUndefined();
  });

  it("goes to the model proxy only when asked, and says how otherwise", () => {
    const names = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
    const parsed = {
      accessToken: "oauth-access-placeholder",
      expiresAt: 1_000_000 + 90 * 60_000,
    };
    // A key in the shell wins, and nothing is said.
    expect(
      laptopModelCredentials({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "set" },
        names,
        useLogin: true,
        login: parsed,
      }),
    ).toEqual({ env: {} });
    // Not asked: nothing is read or passed, and the person is told why.
    const quiet = laptopModelCredentials({ env: {}, names, useLogin: false });
    expect(quiet.env).toEqual({});
    expect(quiet.notice).toContain("claude setup-token");
    expect(quiet.notice).toContain("--claude-login");
    // Asked: the token goes by name for the container's model proxy.
    const asked = laptopModelCredentials({
      env: {},
      names,
      useLogin: true,
      login: parsed,
      now: 1_000_000,
    });
    expect(asked.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-access-placeholder",
    });
    expect(asked.notice).toContain("90 more minutes");
    expect(asked.notice).not.toContain("placeholder");
    // An expired login isn't passed.
    expect(
      laptopModelCredentials({
        env: {},
        names,
        useLogin: true,
        login: parsed,
        now: parsed.expiresAt + 1,
      }).env,
    ).toEqual({});
  });

  it("persists and reads 0600 worker.env for background services and rejects loose permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kado-env-"));
    try {
      const envPath = await writeWorkerEnv(
        { ANTHROPIC_API_KEY: "sk-ant-test" },
        dir,
      );
      expect(statSync(envPath).mode & 0o777).toBe(0o600);
      await writeWorkerEnv({ OPENAI_API_KEY: "sk-openai-test" }, dir);
      expect(
        await readWorkerEnv(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], dir),
      ).toEqual({
        ANTHROPIC_API_KEY: "sk-ant-test",
        OPENAI_API_KEY: "sk-openai-test",
      });
      // Non-allowlisted keys are ignored.
      expect(await readWorkerEnv(["ANTHROPIC_API_KEY"], dir)).toEqual({
        ANTHROPIC_API_KEY: "sk-ant-test",
      });
      // Explicit shell env wins over worker.env.
      expect(
        mergeWorkerEnv(
          {
            ANTHROPIC_API_KEY: "sk-from-file",
            OPENAI_API_KEY: "sk-openai-from-file",
          },
          { ANTHROPIC_API_KEY: "sk-from-shell" },
        ),
      ).toEqual({ OPENAI_API_KEY: "sk-openai-from-file" });
      // Rejects newline injection.
      await expect(
        writeWorkerEnv({ ANTHROPIC_API_KEY: "bad\nKEY=evil" }, dir),
      ).rejects.toThrow(/invalid line breaks/);
      // Rejects world-readable worker.env.
      chmodSync(envPath, 0o644);
      await expect(readWorkerEnv(["ANTHROPIC_API_KEY"], dir)).rejects.toThrow(
        /chmod 600/,
      );
      // Removing a single key keeps remaining keys at 0600; removing the rest deletes the file.
      chmodSync(envPath, 0o600);
      expect(await removeWorkerEnvKeys(["ANTHROPIC_API_KEY"], dir)).toEqual([
        "ANTHROPIC_API_KEY",
      ]);
      expect(statSync(envPath).mode & 0o777).toBe(0o600);
      expect(
        await readWorkerEnv(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], dir),
      ).toEqual({ OPENAI_API_KEY: "sk-openai-test" });
      expect(await removeWorkerEnvKeys([], dir)).toEqual(["OPENAI_API_KEY"]);
      expect(
        await readWorkerEnv(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], dir),
      ).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to pending join.json when reading worker service install config before enrollment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kado-service-install-"));
    try {
      await writePendingJoin(
        {
          requestId: "req_1",
          pool: "team",
          config: {
            kind: "laptop",
            coordinatorUrl: "https://kado.example.com",
            machineName: "laptop",
            repositories: {},
            claudeLogin: true,
            localAgent: "claude",
            localModels: {
              claude: {
                baseUrl: "http://127.0.0.1:11434",
                model: "qwen3",
                apiKeyEnv: "OLLAMA_API_KEY",
              },
            },
          },
        },
        dir,
      );
      const existing = await readServiceInstallConfig(dir);
      expect(existing?.claudeLogin).toBe(true);
      expect(laptopKeyNames(existing!)).toContain("OLLAMA_API_KEY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
