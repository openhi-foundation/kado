import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECOY_ENV, makeDecoys, setDecoyKey } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import { z } from "zod";
import {
  agentEnv,
  browserEnv,
  instanceMetadataAnswers,
  NEVER_TO_AGENT,
  processOptions,
  reapSandbox,
  runProcess,
  sandboxedCommand,
} from "../src";

/** A worker's environment on a pool: what must never reach the agent. */
const WORKER_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/node",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TZ: "UTC",
  AWS_REGION: "us-east-1",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/some-id",
  AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.2/v2/x",
  AWS_CONTAINER_AUTHORIZATION_TOKEN: "t",
  AWS_ACCESS_KEY_ID: "x",
  AWS_SECRET_ACCESS_KEY: "x",
  AWS_SESSION_TOKEN: "x",
  ECS_CONTAINER_METADATA_URI: "http://169.254.170.2/v3/x",
  ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/x",
  KADO_WORKER_TOKEN_SECRET_ARN: "arn:pool",
  KADO_AGENT_SECRET_ARN: "arn:agents",
  KADO_COORDINATOR_URL: "https://kado",
  KADO_STATE_DIR: "/home/node/state",
  KADO_TIER_MODELS: "{}",
  KADO_PLAYWRIGHT_MCP: "playwright-mcp",
  ANTHROPIC_API_KEY: "x",
  CLAUDE_CODE_OAUTH_TOKEN: "x",
  OPENAI_API_KEY: "x",
  GH_TOKEN: "x",
  ANTHROPIC_MODEL: "us.anthropic.claude-sonnet",
  CLAUDE_CODE_USE_BEDROCK: "1",
  HTTPS_PROXY: "http://squid:3128",
  NODE_OPTIONS: "--require /tmp/x.js",
};

describe("the agent's environment", () => {
  it("is built from the allowlist: no credentials, no credentials URI, no Kado settings", () => {
    const env = agentEnv({
      base: WORKER_ENV,
      env: { KADO_URL: "https://kado", KADO_NOTES_TOKEN: "lease-token" },
      passCredentials: false,
    });
    expect(Object.keys(env).sort()).toEqual(
      [
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "TZ",
        "AWS_REGION",
        "KADO_PLAYWRIGHT_MCP",
        "ANTHROPIC_MODEL",
        "HTTPS_PROXY",
        "NO_PROXY",
        "no_proxy",
        "KADO_URL",
        "KADO_NOTES_TOKEN",
      ].sort(),
    );
    // The model proxy on localhost stays direct behind an egress proxy.
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
  });

  it("passes the run's decoy token, and nothing real under its name", () => {
    const { workerToken } = makeDecoys();
    expect(
      agentEnv({ base: {}, env: { [DECOY_ENV]: workerToken } })[DECOY_ENV],
    ).toBe(workerToken);
    expect(
      agentEnv({
        base: { [DECOY_ENV]: "kwt_wrk_real.secret" },
        env: { [DECOY_ENV]: "kwt_wrk_real.secret" },
      })[DECOY_ENV],
    ).toBeUndefined();
  });

  it("never passes the role's credentials, even when Kado's own code sets them", () => {
    const env = agentEnv({
      base: {},
      env: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/x",
        AWS_ACCESS_KEY_ID: "x",
        ECS_CONTAINER_METADATA_URI_V4: "x",
        KADO_WORKER_TOKEN_SECRET_ARN: "x",
        KADO_CACHE: "/cache/acme/app",
        MISE_DATA_DIR: "/tools/mise",
      },
    });
    expect(env).toEqual({
      KADO_CACHE: "/cache/acme/app",
      MISE_DATA_DIR: "/tools/mise",
    });
    for (const name of [
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "ECS_CONTAINER_METADATA_URI",
      "KADO_AGENT_SECRET_ARN",
      "AZURE_CLIENT_SECRET",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_OAUTH_ACCESS_TOKEN",
      "GOOGLE_API_KEY",
      "GOOGLE_CLOUD_API_KEY",
      "CLOUDSDK_AUTH_ACCESS_TOKEN",
      "GH_TOKEN",
      "GITHUB_TOKEN",
    ]) {
      expect(NEVER_TO_AGENT.test(name)).toBe(true);
    }
    for (const name of ["KADO_URL", "KADO_NOTES_TOKEN", "AWS_REGION"]) {
      expect(NEVER_TO_AGENT.test(name)).toBe(false);
    }
  });

  it("never carries the decoy key, from the worker's environment or the run's", () => {
    const key = "k".repeat(48);
    const env = agentEnv({
      base: { ...WORKER_ENV, KADO_DECOY_KEY: key },
      env: { KADO_DECOY_KEY: key },
      passCredentials: true,
    });
    expect(env).not.toHaveProperty("KADO_DECOY_KEY");
    expect(Object.values(env)).not.toContain(key);
    expect(NEVER_TO_AGENT.test("KADO_DECOY_KEY")).toBe(true);
  });

  it("drops Google/Gemini keys and CLOUDSDK_CONFIG from the worker environment", () => {
    const env = agentEnv({
      base: {
        ...WORKER_ENV,
        GOOGLE_CLOUD_API_KEY: "gcloud-secret",
        GEMINI_API_KEY: "gemini-secret",
        CLOUDSDK_CONFIG: "/home/node/.config/gcloud",
      },
      env: { GOOGLE_CLOUD_API_KEY: "gcloud-secret" },
      passCredentials: true,
    });
    expect(env).not.toHaveProperty("GOOGLE_CLOUD_API_KEY");
    expect(env).not.toHaveProperty("GEMINI_API_KEY");
    expect(env).not.toHaveProperty("CLOUDSDK_CONFIG");
  });

  it("lets a developer's own model keys through only without a model proxy", () => {
    const base = { PATH: "/bin", ANTHROPIC_API_KEY: "mine", GH_TOKEN: "x" };
    expect(agentEnv({ base, passCredentials: true })).toEqual({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "mine",
    });
    expect(agentEnv({ base, passCredentials: false })).toEqual({
      PATH: "/bin",
    });
    expect(processOptions({}).passCredentials).toBe(true);
    expect(processOptions({ modelCredentials: "proxy" }).passCredentials).toBe(
      false,
    );
  });

  it("gives the sandbox user its own HOME and lets git work in the worker's worktrees", () => {
    const env = agentEnv({
      base: WORKER_ENV,
      sandbox: { user: "agent", home: "/home/agent" },
      passCredentials: false,
    });
    expect(env.HOME).toBe("/home/agent");
    expect(env.USER).toBe("agent");
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect(env.GIT_CONFIG_VALUE_0).toBe("*");
  });

  it("gives the QA browser a minimal sanitized env without worker or model secrets", () => {
    const env = browserEnv({
      base: {
        ...WORKER_ENV,
        PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright",
        PLAYWRIGHT_MCP_NO_SANDBOX: "true",
        HTTPS_PROXY: "http://127.0.0.1:3128",
        NO_PROXY: "169.254.169.254,internal.example",
      },
      sandbox: { user: "browser", home: "/home/browser" },
    });
    expect(env.HOME).toBe("/home/browser");
    expect(env.USER).toBe("browser");
    expect(env.LOGNAME).toBe("browser");
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/opt/ms-playwright");
    expect(env.PLAYWRIGHT_MCP_NO_SANDBOX).toBe("true");
    expect(env.NO_PROXY).not.toContain("169.254.169.254");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.KADO_TOKEN).toBeUndefined();
    expect(env.KADO_PLAYWRIGHT_MCP).toBeUndefined();
  });
});

describe("running the agent as its own user", () => {
  it("goes through the image's sudo to the sandbox user, never one on the agent's PATH", () => {
    expect(
      sandboxedCommand(
        { user: "agent", home: "/home/agent" },
        "claude",
        ["-p", "--verbose"],
        "/work/bin:/usr/bin",
      ),
    ).toEqual({
      bin: "/usr/bin/sudo",
      argv: [
        "-n",
        "-E",
        "-u",
        "agent",
        "--",
        "/bin/sh",
        "-c",
        'umask 002; PATH="$1"; export PATH; shift; exec "$@"',
        "kado-agent",
        "/work/bin:/usr/bin",
        "claude",
        "-p",
        "--verbose",
      ],
    });
  });

  it("spawns the agent through sudo with only the allowlisted environment", async () => {
    // A stand-in sudo that records what it was asked and with what
    // environment, then runs the command as this user.
    const dir = await mkdtemp(join(tmpdir(), "kado-sudo-"));
    const record = join(dir, "record.json");
    const sudo = join(dir, "sudo");
    await writeFile(
      sudo,
      `#!/usr/bin/env node
const fs = require("fs");
const { spawnSync } = require("child_process");
const args = process.argv.slice(2);
if (args.includes("pkill")) process.exit(0);
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, env: process.env }));
const rest = args.slice(args.indexOf("--") + 1);
const r = spawnSync(rest[0], rest.slice(1), { stdio: "inherit" });
process.exit(r.status ?? 1);
`,
    );
    await chmod(sudo, 0o755);
    const before = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = "/v2/credentials/x";
    const lines: Array<string> = [];
    try {
      const result = await runProcess({
        bin: "echo",
        argv: ["hello"],
        cwd: dir,
        signal: new AbortController().signal,
        env: { PATH: `${dir}:${process.env.PATH}`, KADO_NOTES_TOKEN: "t" },
        sandbox: { user: "agent", home: "/home/agent", sudo },
        passCredentials: false,
        onLine: (line) => lines.push(line),
      });
      expect(result.exitCode).toBe(0);
    } finally {
      if (before === undefined) {
        delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
      } else {
        process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = before;
      }
    }
    expect(lines).toEqual(["hello"]);
    const seen = z
      .object({
        args: z.array(z.string()),
        env: z.record(z.string(), z.string()),
      })
      .parse(JSON.parse(await readFile(record, "utf8")));
    expect(seen.args.slice(0, 4)).toEqual(["-n", "-E", "-u", "agent"]);
    expect(seen.env.HOME).toBe("/home/agent");
    expect(seen.env.KADO_NOTES_TOKEN).toBe("t");
    expect(seen.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBeUndefined();
  });

  // Where it can really change user (as root, with sudo), the agent's
  // process runs with the sandbox user's uid.
  const root = process.getuid?.() === 0 && hasSudo() && hasUser("nobody");
  it.if(root)("runs the agent with the sandbox user's uid", async () => {
    const lines: Array<string> = [];
    await runProcess({
      bin: "id",
      argv: ["-un"],
      cwd: tmpdir(),
      signal: new AbortController().signal,
      sandbox: { user: "nobody", home: "/nonexistent" },
      onLine: (line) => lines.push(line),
    });
    expect(lines).toEqual(["nobody"]);
  });
});

function hasSudo() {
  try {
    execFileSync("sudo", ["-n", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function hasUser(name: string) {
  try {
    execFileSync("id", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("reaping the agent's processes", () => {
  const sandbox = { user: "agent", home: "/home/agent", sudo: "/sudo" };

  it("kills until none are left", async () => {
    // Two processes forked while the first kill ran.
    let alive = 3;
    const calls: Array<string> = [];
    const clear = await reapSandbox(sandbox, {
      pauseMs: 0,
      run: async (bin, argv) => {
        calls.push([bin, ...argv].join(" "));
        if (bin === "pgrep") return alive > 0 ? 0 : 1;
        alive -= 1;
        return 0;
      },
    });
    expect(clear).toBe(true);
    expect(calls.filter((c) => c.startsWith("/sudo"))).toEqual([
      "/sudo -n -u agent -- pkill -KILL -u agent",
      "/sudo -n -u agent -- pkill -KILL -u agent",
      "/sudo -n -u agent -- pkill -KILL -u agent",
    ]);
    expect(calls.at(-1)).toBe("pgrep -u agent");
  });

  it("gives up after its rounds when a process keeps coming back", async () => {
    let kills = 0;
    const clear = await reapSandbox(sandbox, {
      pauseMs: 0,
      rounds: 4,
      run: async (bin) => {
        if (bin === "pgrep") return 0;
        kills += 1;
        return 0;
      },
    });
    expect(clear).toBe(false);
    expect(kills).toBe(4);
  });

  it("still kills once when it can't look", async () => {
    let kills = 0;
    const clear = await reapSandbox(sandbox, {
      pauseMs: 0,
      run: async (bin) => {
        if (bin === "pgrep") return 127;
        kills += 1;
        return 0;
      },
    });
    expect(clear).toBe(false);
    expect(kills).toBe(1);
  });
});

describe("instance metadata", () => {
  it("never puts a metadata host on the agent's NO_PROXY, so the egress proxy refuses it", () => {
    const env = agentEnv({
      base: {
        HTTPS_PROXY: "http://squid:3128",
        NO_PROXY:
          "169.254.169.254,169.254.170.2,[fd00:ec2::254],metadata.google.internal,.amazonaws.com",
      },
    });
    expect(env.NO_PROXY).toBe(".amazonaws.com,127.0.0.1,localhost,::1");
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  /** A stand-in sudo that runs the command as this user. */
  const standInSudo = async (exit?: number) => {
    const dir = await mkdtemp(join(tmpdir(), "kado-sudo-"));
    const sudo = join(dir, "sudo");
    await writeFile(
      sudo,
      exit === undefined
        ? `#!/usr/bin/env node
const { spawnSync } = require("child_process");
const args = process.argv.slice(2);
const rest = args.slice(args.indexOf("--") + 1);
const r = spawnSync(rest[0], rest.slice(1), { stdio: "inherit" });
process.exit(r.status ?? 1);
`
        : `#!/bin/sh\necho "sudo: a password is required" >&2\nexit ${exit}\n`,
    );
    await chmod(sudo, 0o755);
    return { user: "agent", home: "/home/agent", sudo };
  };

  it("names the address that answers the agent's user", async () => {
    const server = createServer((_req, res) => res.end("ami-id"));
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    const { port } = server.address() as AddressInfo;
    try {
      const sandbox = await standInSudo();
      expect(
        await instanceMetadataAnswers(sandbox, {
          hosts: ["127.0.0.1"],
          port,
          runtime: process.execPath,
        }),
      ).toBe("127.0.0.1");
    } finally {
      server.close();
    }
  });

  it("finds nothing where nothing answers", async () => {
    const server = createServer();
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    const { port } = server.address() as AddressInfo;
    server.close();
    const sandbox = await standInSudo();
    expect(
      await instanceMetadataAnswers(sandbox, {
        hosts: ["127.0.0.1"],
        port,
        timeoutMs: 500,
        runtime: process.execPath,
      }),
    ).toBeUndefined();
  });

  it("fails when it can't ask as the agent's user", async () => {
    const sandbox = await standInSudo(1);
    await expect(
      instanceMetadataAnswers(sandbox, { hosts: ["127.0.0.1"], port: 1 }),
    ).rejects.toThrow("couldn't check instance metadata as agent");
  });
});
