import { describe, expect, it } from "bun:test";
import {
  agentEnvironment,
  attachInstallation,
  cloudEnvironment,
  cloudWorkerConfig,
  readCloudIdentity,
  workerLog,
} from "../src";

describe("cloud worker setup", () => {
  it("keeps agent credentials and refuses anything that could redirect the worker", () => {
    expect(
      agentEnvironment({
        ANTHROPIC_API_KEY: "a",
        CLAUDE_CODE_OAUTH_TOKEN: "b",
        OPENAI_API_KEY: "c",
        AWS_ACCESS_KEY_ID: "x",
        KADO_COORDINATOR_URL: "x",
        PATH: "/evil",
        HOME: "/tmp",
        NODE_OPTIONS: "--require evil",
        lower_case: "x",
        EMPTY: "",
        NUMBER: 5,
      }),
    ).toEqual({
      ANTHROPIC_API_KEY: "a",
      CLAUDE_CODE_OAUTH_TOKEN: "b",
      OPENAI_API_KEY: "c",
    });
  });

  it("needs the coordinator URL and token secret", () => {
    expect(() => cloudEnvironment({})).toThrow(/KADO_COORDINATOR_URL/);
    expect(
      cloudEnvironment({
        KADO_COORDINATOR_URL: "https://x",
        KADO_WORKER_TOKEN_SECRET_ARN: "arn:t",
        KADO_AGENT_SECRET_ARN: "",
      }),
    ).toEqual({
      coordinatorUrl: "https://x",
      tokenSecretArn: "arn:t",
      poolId: undefined,
      slot: undefined,
      idleExitMs: undefined,
      agentSecretArn: undefined,
      settings: undefined,
    });
  });

  it("reads its pool, slot and idle window", () => {
    expect(
      cloudEnvironment({
        KADO_COORDINATOR_URL: "https://x",
        KADO_WORKER_TOKEN_SECRET_ARN: "arn:t",
        KADO_POOL: "mercury",
        KADO_SLOT: "2",
        KADO_IDLE_EXIT_MS: "180000",
      }),
    ).toMatchObject({ poolId: "mercury", slot: 2, idleExitMs: 180_000 });
    expect(() =>
      cloudEnvironment({
        KADO_COORDINATOR_URL: "https://x",
        KADO_WORKER_TOKEN_SECRET_ARN: "arn:t",
        KADO_SLOT: "0",
      }),
    ).toThrow(/KADO_SLOT/);
  });

  it("defaults egressEnforce to true when KADO_EGRESS_PROXY is set unless explicitly 0", () => {
    const base = {
      KADO_COORDINATOR_URL: "https://x",
      KADO_WORKER_TOKEN_SECRET_ARN: "arn:t",
    };
    const withProxy = { ...base, KADO_EGRESS_PROXY: "http://proxy:3128" };

    expect(cloudEnvironment(base).egressEnforce).toBeUndefined();
    expect(cloudEnvironment(withProxy).egressEnforce).toBe(true);
    expect(
      cloudEnvironment({ ...withProxy, KADO_EGRESS_ENFORCE: "1" })
        .egressEnforce,
    ).toBe(true);
    expect(
      cloudEnvironment({ ...withProxy, KADO_EGRESS_ENFORCE: "true" })
        .egressEnforce,
    ).toBe(true);
    expect(
      cloudEnvironment({ ...withProxy, KADO_EGRESS_ENFORCE: "0" })
        .egressEnforce,
    ).toBe(false);
  });

  it("takes only its own slot's identity from the pool secret", async () => {
    const client = {
      send: async () => ({
        SecretString: JSON.stringify({
          slots: {
            "1": { workerId: "wrk_1", token: "t1" },
            "2": { workerId: "wrk_2", token: "t2" },
          },
        }),
      }),
    };
    expect(await readCloudIdentity("arn:t", 2, client as never)).toEqual({
      workerId: "wrk_2",
      token: "t2",
    });
    expect(
      await readCloudIdentity("arn:t", 3, client as never),
    ).toBeUndefined();
  });

  it("builds a cloud config with agent settings", () => {
    const config = cloudWorkerConfig({
      environment: {
        coordinatorUrl: "https://x",
        tokenSecretArn: "arn:t",
        settings: JSON.stringify({
          agents: { claude: { permissionMode: "acceptEdits" } },
        }),
      },
      identity: { workerId: "wrk_1", token: "kwt_wrk_1.s" },
      machineName: "kado",
    });
    expect(config).toMatchObject({
      kind: "cloud",
      workerId: "wrk_1",
      repositories: {},
      agents: { claude: { permissionMode: "acceptEdits" } },
    });
  });
});

describe("attach", () => {
  const client = (stacks: Record<string, Record<string, string>>) => ({
    send: async (command: { input: { StackName?: string } }) => {
      const outputs = stacks[command.input.StackName ?? ""];
      if (!outputs) {
        throw new Error(
          `Stack with id ${command.input.StackName} does not exist`,
        );
      }
      return {
        Stacks: [
          {
            Outputs: Object.entries(outputs).map(
              ([OutputKey, OutputValue]) => ({
                OutputKey,
                OutputValue,
              }),
            ),
          },
        ],
      };
    },
  });

  it("reads what deploy would have saved from the stack outputs", async () => {
    expect(
      await attachInstallation({
        name: "kado",
        region: "us-east-1",
        profile: "kado-prod",
        client: client({
          "kado-app": {
            ApiUrl: "https://api.example",
            AdminSecretArn: "arn:admin",
            GitHubSecretArn: "arn:github",
          },
          "kado-worker": { AgentCredentialsSecretArn: "arn:agents" },
        }) as never,
      }),
    ).toEqual({
      name: "kado",
      region: "us-east-1",
      profile: "kado-prod",
      url: "https://api.example",
      adminSecretArn: "arn:admin",
      gitHubSecretArn: "arn:github",
      agentCredentialsSecretArn: "arn:agents",
    });
  });

  it("works without a cloud worker and refuses a missing deployment", async () => {
    const attached = await attachInstallation({
      name: "kado",
      region: "us-east-1",
      profile: "p",
      client: client({
        "kado-app": { ApiUrl: "https://api.example" },
      }) as never,
    });
    expect(attached.agentCredentialsSecretArn).toBeUndefined();
    await expect(
      attachInstallation({
        name: "kado",
        region: "us-east-1",
        profile: "p",
        client: client({}) as never,
      }),
    ).rejects.toThrow(/deploy it first/);
  });
});

describe("the cloud worker's model access", () => {
  it("keeps Kado's agent credentials out of the environment agents start from", async () => {
    const { loadAgentCredentials } = await import("../src/cloud");
    const before = process.env.OPENAI_API_KEY;
    const client = {
      send: async () => ({
        SecretString: JSON.stringify({ OPENAI_API_KEY: "openai-test-value" }),
      }),
    } as unknown as Parameters<typeof loadAgentCredentials>[1];
    expect(await loadAgentCredentials("arn:agents", client)).toEqual({
      OPENAI_API_KEY: "openai-test-value",
    });
    expect(process.env.OPENAI_API_KEY).toBe(before);
  });

  it("sends Claude to Bedrock with the task's own credentials, and the rest by key", async () => {
    const { modelUpstreams } = await import("../src/cloud");
    const aws = async () => ({ accessKeyId: "a", secretAccessKey: "b" });
    const upstreams = modelUpstreams({
      credentials: { OPENAI_API_KEY: "o" },
      env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
      aws,
    });
    expect(upstreams.bedrock?.region).toBe("us-east-1");
    expect(upstreams.anthropic).toBeUndefined();
    expect(upstreams.openai).toEqual({ apiKey: "o" });
    expect(
      modelUpstreams({
        credentials: { CLAUDE_CODE_OAUTH_TOKEN: "t" },
        env: {},
        aws,
      }),
    ).toEqual({ anthropic: { oauthToken: "t" } });
  });

  it("wires Gemini on Vertex from GOOGLE_CLOUD_PROJECT, defaulting to the global location", async () => {
    const { modelUpstreams } = await import("../src/cloud");
    const google = async () => "t";
    expect(
      modelUpstreams({ credentials: {}, env: {}, google }).vertex,
    ).toBeUndefined();
    expect(
      modelUpstreams({
        credentials: {},
        env: { GOOGLE_CLOUD_PROJECT: "p" },
      }).vertex,
    ).toBeUndefined();
    expect(
      modelUpstreams({
        credentials: {},
        env: { GOOGLE_CLOUD_PROJECT: "p" },
        google,
      }).vertex,
    ).toEqual({ project: "p", location: "global", token: google });
    expect(
      modelUpstreams({
        credentials: {},
        env: { GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "us-east5" },
        google,
      }).vertex?.location,
    ).toBe("us-east5");
  });

  it("runs agents as the image's agent user only inside the image", async () => {
    const { agentSandbox } = await import("../src/cloud");
    expect(agentSandbox({})).toBeUndefined();
    expect(agentSandbox({ KADO_AGENT_USER: "agent" })).toEqual({
      user: "agent",
      home: "/home/agent",
    });
    expect(
      agentSandbox({
        KADO_AGENT_USER: "agent",
        KADO_BROWSER_USER: "browser",
        KADO_BROWSER_HOME: "/home/browser",
        KADO_BROWSER_SECRETS_DIR: "/var/tmp/kado-qa-secrets",
        KADO_BROWSER_OUTPUT_DIR: "/var/tmp/kado-qa",
      }),
    ).toEqual({
      user: "agent",
      home: "/home/agent",
      browser: {
        user: "browser",
        home: "/home/browser",
        secretsDir: "/var/tmp/kado-qa-secrets",
        outputDir: "/var/tmp/kado-qa",
      },
    });
    expect(() => agentSandbox({ KADO_AGENT_USER: "root; rm" })).toThrow();
    expect(() =>
      agentSandbox({
        KADO_AGENT_USER: "agent",
        KADO_BROWSER_USER: "bad user",
      }),
    ).toThrow();
  });
});

describe("the worker's log", () => {
  it("puts security lines on one line each, with the pool, for the alarms", () => {
    const lines: Array<string> = [];
    const log = workerLog("pool-1", (line) => lines.push(line));
    log("kado.guard", { decision: "deny", rule: "egress" });
    log("claimed", { assignmentId: "asg_1" });
    expect(JSON.parse(lines[0])).toEqual({
      msg: "kado.guard",
      decision: "deny",
      rule: "egress",
      pool: "pool-1",
    });
    expect(lines[0]).not.toContain("\n");
    expect(lines[1]).toContain("\n");
  });
});
