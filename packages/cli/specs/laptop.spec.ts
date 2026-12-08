import {
  containerClonePath,
  inContainerConfig,
  type WorkerConfig,
} from "@kado/worker";
import { describe, expect, it } from "bun:test";
import { laptopModelCredentials, readClaudeLogin } from "../src/claude-login";
import { laptopWorkerLaunch } from "../src/laptop";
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
});
