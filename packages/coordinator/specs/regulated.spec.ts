import type { OrgNote } from "@kado/protocol";
import { afterEach, describe, expect, test } from "bun:test";
import {
  applyRetention,
  checkEgress,
  CoordinatorError,
  CoordinatorTurns,
  ForgetFollowUpFailed,
  Guard,
  MemoryUnavailable,
  ModelProviderRegistry,
  routedMemory,
  BedrockChatModel,
  Coordinator,
  createDocumentClient,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  OrgMemory,
} from "../src";
import { GUARD_LIMITS } from "../src/guard/guard";
import type { AuditEvent, OrgMemoryProvider } from "../src";
import {
  installModelProviders,
  resolveOptionalRouter,
  resolveRuntimeModel,
} from "../src/lambda/runtime";
import { resolveChatModel } from "../src/models/router";

const note = (id: string, createdAt: string): OrgNote => ({
  id,
  createdAt,
  lastSeenAt: createdAt,
  owner: "acme",
  kind: "area",
  subject: "app",
  text: "Application",
  source: "operator",
  status: "active",
  count: 1,
});

const client = createDocumentClient({
  ...LOCAL_AWS_CONFIG,
  endpoint: "http://127.0.0.1:1",
});

/** Just the operations these specs touch. */
const store = (notes: Array<OrgNote> = []) => {
  const removed: Array<string> = [];
  const provider: OrgMemoryProvider = new OrgMemory(client, "regulated");
  provider.list = async () => notes;
  provider.remove = async (_owner, id) => {
    removed.push(id);
  };
  provider.render = async () => "notes";
  provider.forget = async () => 2;
  return { provider, removed };
};

const nothing = { retrieve: false, write: false, delete: false };
const caps = { retrieve: true, write: true, delete: true };

describe("model providers", () => {
  const fake = { name: "inside", create: () => new BedrockChatModel("m") };

  test("an installation picks one by name; unknown names fail", () => {
    const registry = new ModelProviderRegistry([fake]);
    expect(
      registry.create("inside", "m", {}, { protectedData: false }),
    ).toBeDefined();
    expect(() =>
      registry.create("nope", "m", {}, { protectedData: false }),
    ).toThrow("isn't configured");
  });

  test("refuses a Kado name and a repeat", () => {
    expect(
      () => new ModelProviderRegistry([{ ...fake, name: "openai" }]),
    ).toThrow("would replace");
    expect(
      () => new ModelProviderRegistry([{ ...fake, name: "Bedrock" }]),
    ).toThrow("would replace");
    expect(() => new ModelProviderRegistry([fake, fake])).toThrow(
      "two model providers",
    );
  });

  test("protected data needs a provider that declares it", () => {
    const registry = new ModelProviderRegistry([
      fake,
      { ...fake, name: "vault", protectedData: true },
    ]);
    expect(() =>
      registry.create("inside", "m", {}, { protectedData: true }),
    ).toThrow("isn't declared");
    expect(
      registry.create("vault", "m", {}, { protectedData: true }),
    ).toBeDefined();
  });

  test("resolveChatModel routes built-ins directly and custom providers through the registry", () => {
    const insideModel = new BedrockChatModel("inside-m");
    const vaultModel = new BedrockChatModel("vault-m");
    const registry = new ModelProviderRegistry([
      { name: "inside", create: () => insideModel },
      { name: "vault", protectedData: true, create: () => vaultModel },
    ]);

    expect(
      resolveChatModel({
        provider: "bedrock",
        model: "us.anthropic.claude-haiku-5-5",
        keys: {},
        protectedData: false,
      }).modelId,
    ).toBe("us.anthropic.claude-haiku-5-5");

    expect(() =>
      resolveChatModel({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        keys: {},
        protectedData: false,
      }),
    ).toThrow("no Anthropic API key is stored");

    expect(
      resolveChatModel({
        provider: "openai",
        model: "gpt-6-mini",
        keys: { openai: "sk-test" },
        protectedData: false,
      }),
    ).toBeDefined();

    expect(
      resolveChatModel({
        provider: "inside",
        model: "inside-m",
        keys: {},
        registry,
        protectedData: false,
      }),
    ).toBe(insideModel);

    expect(() =>
      resolveChatModel({
        provider: "inside",
        model: "inside-m",
        keys: {},
        registry,
        protectedData: true,
      }),
    ).toThrow(CoordinatorError);

    expect(
      resolveChatModel({
        provider: "vault",
        model: "vault-m",
        keys: {},
        registry,
        protectedData: true,
      }),
    ).toBe(vaultModel);

    expect(() =>
      resolveChatModel({
        provider: "missing",
        model: "m",
        keys: {},
        registry,
        protectedData: false,
      }),
    ).toThrow("isn't configured");

    expect(() =>
      resolveChatModel({
        provider: "missing",
        model: "m",
        keys: {},
        protectedData: false,
      }),
    ).toThrow("isn't configured");
  });

  test("resolveChatModel rejects text-only built-ins when requireTools is true", () => {
    const customModel = new BedrockChatModel("custom-tool-m");
    const registry = new ModelProviderRegistry([
      { name: "custom", create: () => customModel },
    ]);

    expect(() =>
      resolveChatModel({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        keys: { anthropic: "sk-ant" },
        protectedData: false,
        requireTools: true,
      }),
    ).toThrow(/text-only/);

    expect(() =>
      resolveChatModel({
        provider: "openai",
        model: "gpt-6-mini",
        keys: { openai: "sk-oai" },
        protectedData: false,
        requireTools: true,
      }),
    ).toThrow(/text-only/);

    expect(
      resolveChatModel({
        provider: "bedrock",
        model: "us.anthropic.claude-sonnet-5-5",
        keys: {},
        maxTokens: 4_000,
        protectedData: false,
        requireTools: true,
      }).modelId,
    ).toBe("us.anthropic.claude-sonnet-5-5");

    expect(
      resolveChatModel({
        provider: "custom",
        model: "custom-tool-m",
        keys: {},
        registry,
        protectedData: false,
        requireTools: true,
      }),
    ).toBe(customModel);
  });
});

describe("lambda runtime model provider wiring", () => {
  afterEach(() => {
    installModelProviders(undefined);
  });

  test("resolveRuntimeModel routes router, assistant, and lead through installed registry and enforces policy", () => {
    const seen: Array<{
      model: string;
      baseUrl?: string;
    }> = [];
    const vaultModel = new BedrockChatModel("vault-m");
    const plainModel = new BedrockChatModel("plain-m");

    installModelProviders(
      [
        {
          name: "vault",
          protectedData: true,
          create: (deps) => {
            seen.push({
              model: deps.model,
              baseUrl: deps.baseUrl,
            });
            return vaultModel;
          },
        },
        {
          name: "plain",
          create: () => plainModel,
        },
      ],
      { protectedData: true },
    );

    expect(
      resolveRuntimeModel({
        role: "router",
        keys: {},
        env: {
          KADO_ROUTER_PROVIDER: "vault",
          KADO_ROUTER_MODEL: "r-1",
          KADO_ROUTER_BASE_URL: "https://router.example",
        },
      }),
    ).toBe(vaultModel);

    expect(
      resolveRuntimeModel({
        role: "assistant",
        tier: "medium",
        keys: {},
        env: {
          KADO_ASSISTANT_PROVIDER: "vault",
          KADO_ASSISTANT_BASE_URL: "https://assistant.example",
        },
      }),
    ).toBe(vaultModel);

    expect(
      resolveRuntimeModel({
        role: "lead",
        keys: {},
        env: {
          KADO_ASSISTANT_PROVIDER: "vault",
          KADO_ASSISTANT_BASE_URL: "https://lead.example",
        },
      }),
    ).toBe(vaultModel);

    expect(seen).toEqual([
      {
        model: "r-1",
        baseUrl: "https://router.example",
      },
      {
        model: "us.anthropic.claude-sonnet-5-5",
        baseUrl: "https://assistant.example",
      },
      {
        model: "us.anthropic.claude-opus-5-5",
        baseUrl: "https://lead.example",
      },
    ]);

    expect(() =>
      resolveRuntimeModel({
        role: "router",
        keys: {},
        env: { KADO_ROUTER_PROVIDER: "plain" },
      }),
    ).toThrow(CoordinatorError);

    expect(() =>
      resolveRuntimeModel({
        role: "assistant",
        keys: { anthropic: "sk-ant" },
        env: { KADO_ASSISTANT_PROVIDER: "anthropic" },
      }),
    ).toThrow(/text-only/);

    expect(() =>
      resolveRuntimeModel({
        role: "lead",
        keys: { openai: "sk-oai" },
        env: { KADO_ASSISTANT_PROVIDER: "openai" },
      }),
    ).toThrow(/text-only/);

    expect(() =>
      resolveRuntimeModel({
        role: "router",
        keys: {},
        env: { KADO_ROUTER_PROVIDER: "unregistered" },
      }),
    ).toThrow(CoordinatorError);
  });

  test("resolveOptionalRouter rethrows CoordinatorError fail-closed and swallows non-policy errors", async () => {
    const unavailable = new CoordinatorError(
      "unavailable",
      "provider unavailable",
    );
    const forbidden = new CoordinatorError("forbidden", "protected data");

    await expect(
      resolveOptionalRouter(async () => {
        throw unavailable;
      }),
    ).rejects.toBe(unavailable);

    await expect(
      resolveOptionalRouter(async () => {
        throw forbidden;
      }),
    ).rejects.toBe(forbidden);

    expect(
      await resolveOptionalRouter(async () => {
        throw new Error("transient network failure");
      }),
    ).toBeUndefined();
  });

  test("Guard rethrows CoordinatorError from its reviewer model fail-closed", async () => {
    const unavailable = new CoordinatorError(
      "unavailable",
      "provider unavailable",
    );
    const guard = new Guard(
      {
        guard: {
          runGuardInfo: async () => ({
            related: [],
            egress: [],
            qaOrigins: [],
          }),
          countGuarded: async () => ({ comments: 1, issues: 0 }),
          recordGuardEvent: async () => {
            throw new Error("Unexpected decision before review");
          },
          denyRun: async () => {
            throw new Error("Unexpected denial before review");
          },
        },
      },
      {
        hold: async () => {
          throw new Error("Unexpected hold before review");
        },
      },
      async () => {
        throw unavailable;
      },
    );

    await expect(
      guard.check(
        {
          tool: "comment",
          input: {
            repository: "acme/app",
            number: 1,
            body: "x".repeat(GUARD_LIMITS.longComment + 1),
          },
        },
        {
          assignmentId: "asg_1",
          taskId: "task_1",
          title: "Typo",
          repository: "acme/app",
          instructions: "fix the typo",
          kind: "code",
          baseRef: "main",
          requiredCapabilities: [],
          state: "running",
          generation: 1,
          source: { kind: "github", deliveryId: "delivery_1" },
          createdAt: "2026-11-17T12:00:00.000Z",
          updatedAt: "2026-11-17T12:00:00.000Z",
        },
      ),
    ).rejects.toBe(unavailable);
  });

  test("CoordinatorTurns.answer rethrows CoordinatorError from deps.model fail-closed", async () => {
    const unavailable = new CoordinatorError(
      "unavailable",
      "the built-in anthropic provider is text-only",
    );
    const coordinator = new Coordinator({
      client,
      tableName: "regulated",
      artifacts: new FileArtifactStore("regulated"),
    });
    coordinator.budgetReached = async () => undefined;
    coordinator.countTurnSpend = async () => true;
    const turns = new CoordinatorTurns({
      coordinator,
      tools: [],
      model: async () => {
        throw unavailable;
      },
      system: async () => "system",
    });

    await expect(
      turns.answer({
        owner: "acme",
        turnId: "turn_1",
        messages: [{ role: "user", content: [{ text: "hi" }] }],
        context: {
          team: "T1",
          channel: "C1",
          threadTs: "1.1",
          user: "U1",
          userName: "sam",
          owners: ["acme"],
          work: { repository: "acme/app" },
          post: async () => {
            throw new Error("Unexpected post while the model is unavailable");
          },
        },
      }),
    ).rejects.toBe(unavailable);
  });
});

const collect = () => {
  const events: Array<AuditEvent> = [];
  return { events, audit: (e: AuditEvent) => void events.push(e) };
};

describe("audit and data-eligible memory", () => {
  test("every read, write and delete is audited before it runs", async () => {
    const { events, audit } = collect();
    const { provider } = store();
    const memory = routedMemory(provider, async () => undefined, [], {
      audit,
    });
    await memory.render("acme", "r");
    await memory.remove("acme", "n1");
    expect(events.map((e) => [e.action, e.operation, e.owner])).toEqual([
      ["read", "render", "acme"],
      ["delete", "remove", "acme"],
    ]);
  });

  test("a failing audit hook stops the operation", async () => {
    const { provider, removed } = store();
    const memory = routedMemory(provider, async () => undefined, [], {
      audit: () => {
        throw new Error("audit log down");
      },
    });
    await expect(memory.remove("acme", "n1")).rejects.toThrow("audit log down");
    expect(removed).toEqual([]);
  });

  test("a protected owner is never routed to a store not declared for it", async () => {
    const other = store();
    const memory = routedMemory(
      store().provider,
      async (owner) => (owner === "clinic" ? "vault" : undefined),
      [
        {
          name: "vault",
          capabilities: caps,
          protectedData: true,
          provider: other.provider,
        },
      ],
      { protectedOwner: async (owner) => owner === "clinic" },
    );
    expect(await memory.render("clinic", "r")).toBe("notes");
    const plain = routedMemory(store().provider, async () => undefined, [], {
      protectedOwner: async () => true,
    });
    await expect(plain.render("clinic", "r")).rejects.toBeInstanceOf(
      MemoryUnavailable,
    );
  });
});

describe("audit order, refusals and cross-owner reach", () => {
  test("an unsupported operation is not audited as an access", async () => {
    const { events, audit } = collect();
    const memory = routedMemory(
      store().provider,
      async () => "frozen",
      [{ name: "frozen", capabilities: nothing, provider: store().provider }],
      { audit },
    );
    await expect(memory.remove("acme", "n1")).rejects.toThrow(
      "doesn't support",
    );
    expect(events).toEqual([]);
  });

  test("a refused protected owner is audited as refused", async () => {
    const { events, audit } = collect();
    const memory = routedMemory(store().provider, async () => undefined, [], {
      audit,
      protectedOwner: async () => true,
    });
    await expect(memory.render("clinic", "r")).rejects.toBeInstanceOf(
      MemoryUnavailable,
    );
    expect(events.map((e) => [e.action, e.outcome, e.owner, e.store])).toEqual([
      ["access", "refused", "clinic", "dynamodb"],
    ]);
  });

  test("a protected owner is refused on dynamodb unless defaultProtectedData", async () => {
    const refused = routedMemory(store().provider, async () => undefined, [], {
      protectedOwner: async () => true,
      defaultProtectedData: false,
    });
    await expect(refused.render("clinic", "r")).rejects.toBeInstanceOf(
      MemoryUnavailable,
    );
    const served = routedMemory(store().provider, async () => undefined, [], {
      protectedOwner: async () => true,
      defaultProtectedData: true,
    });
    expect(await served.render("clinic", "r")).toBe("notes");
  });

  test("the default store can be declared eligible", async () => {
    const memory = routedMemory(store().provider, async () => undefined, [], {
      protectedOwner: async () => true,
      defaultProtectedData: true,
    });
    expect(await memory.render("clinic", "r")).toBe("notes");
  });

  test("a cross-owner compaction skips a protected owner on an undeclared store", async () => {
    const { provider } = store();
    provider.compactions = async () =>
      ["clinic", "shop"].map((owner) => ({
        owner,
        repository: `${owner}/app`,
        older: [],
      }));
    const memory = routedMemory(provider, async () => undefined, [], {
      protectedOwner: async (o) => o === "clinic",
    });
    const owners = (await memory.compactions()).map((c) => c.owner);
    expect(owners).toEqual(["shop"]);
  });

  test("forget reaches every store, audited, even for a protected owner", async () => {
    const { events, audit } = collect();
    const memory = routedMemory(store().provider, async () => undefined, [], {
      audit,
      protectedOwner: async () => true,
    });
    expect(await memory.forget("clinic", "sam")).toBe(2);
    expect(events.map((e) => [e.action, e.operation, e.owner])).toEqual([
      ["delete", "forget", "clinic"],
    ]);
  });
});

describe("retention and forgetting", () => {
  test("removes the notes the hook calls expired", async () => {
    const { provider, removed } = store([
      note("old", "2020-01-01"),
      note("new", "2030-01-01"),
    ]);
    const ids = await applyRetention(
      routedMemory(provider, async () => undefined),
      "acme",
      { expired: (_o, n) => n.createdAt < "2025" },
    );
    expect(ids).toEqual(["old"]);
    expect(removed).toEqual(["old"]);
  });

  test("tells the hook who was forgotten", async () => {
    const seen: Array<unknown> = [];
    const memory = routedMemory(store().provider, async () => undefined, [], {
      retention: { forgotten: (e) => void seen.push(e) },
    });
    expect(await memory.forget("acme", "sam")).toBe(2);
    expect(seen).toEqual([{ owner: "acme", subject: "sam", removed: 2 }]);
  });
});

describe("retention through routed memory", () => {
  test("expired notes are removed and each removal is audited", async () => {
    const { events, audit } = collect();
    const { provider, removed } = store([
      note("old", "2020-01-01"),
      note("new", "2030-01-01"),
    ]);
    const memory = routedMemory(provider, async () => undefined, [], {
      audit,
    });
    const ids = await applyRetention(memory, "acme", {
      expired: (_o, n) => n.createdAt < "2025",
    });
    expect(ids).toEqual(["old"]);
    expect(removed).toEqual(["old"]);
    expect(events.map((e) => [e.action, e.operation])).toEqual([
      ["read", "list"],
      ["delete", "remove"],
    ]);
  });
});

describe("retention on a raw provider", () => {
  test("is refused, so it can't skip the audit hook", async () => {
    const { provider, removed } = store([note("old", "2020-01-01")]);
    const error = await applyRetention(
      // @ts-expect-error a raw provider is not accepted by type
      provider,
      "acme",
      { expired: () => true },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(removed).toEqual([]);
  });
});

describe("audit events hold no protected data", () => {
  test("write, remove and forget carry ids only, never note text", async () => {
    const { events, audit } = collect();
    const { provider } = store();
    provider.add = async (owner, input) => ({
      ...note("n1", "2026-01-01"),
      owner,
      ...input,
    });
    provider.forget = async () => 1;
    const memory = routedMemory(provider, async () => undefined, [], {
      audit,
    });
    const input = {
      kind: "area",
      subject: "SECRET-TITLE",
      text: "SECRET-BODY",
      title: "SECRET-TITLE",
    } satisfies Parameters<OrgMemoryProvider["add"]>[1] & { title: string };
    await memory.add("acme", input);
    await memory.remove("acme", "n1");
    await memory.forget("acme", "sam");
    expect(events.length).toBe(3);
    const keys = [
      "action",
      "at",
      "operation",
      "outcome",
      "owner",
      "protectedData",
      "store",
    ];
    const withSubject = [...keys, "subject"];
    const [write, remove, forget] = events;
    expect(Object.keys(write).toSorted()).toEqual(keys);
    expect(Object.keys(remove).toSorted()).toEqual(withSubject);
    expect(Object.keys(forget).toSorted()).toEqual(withSubject);
    expect([remove.subject, forget.subject]).toEqual(["n1", "sam"]);
    expect(JSON.stringify(events)).not.toContain("SECRET");
  });
});

describe("forget follow-up", () => {
  const failing = {
    forgotten: () => {
      throw new Error("downstream down");
    },
  };

  test("a failing hook leaves the removal standing and says so", async () => {
    const memory = routedMemory(store().provider, async () => undefined, [], {
      retention: failing,
    });
    const error = await memory.forget("acme", "sam").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForgetFollowUpFailed);
    expect(error).toMatchObject({ removed: 2 });
  });

  test("with a handler the failure is reported apart and forget returns", async () => {
    const reported: Array<unknown> = [];
    const memory = routedMemory(store().provider, async () => undefined, [], {
      retention: failing,
      onForgetFollowUpError: (e) => void reported.push(e),
    });
    expect(await memory.forget("acme", "sam")).toBe(2);
    expect(reported).toHaveLength(1);
  });
});

const reg = (protectedData: boolean) => ({
  name: "vault",
  capabilities: caps,
  protectedData,
  provider: store().provider,
});

describe("memory provider registrations", () => {
  test("a repeated name is rejected, not overwritten", () => {
    expect(() =>
      routedMemory(store().provider, async () => undefined, [
        reg(true),
        reg(false),
      ]),
    ).toThrow("two memory providers are named vault");
  });
});

describe("egress controls", () => {
  const request = {
    owner: "acme",
    host: "example.com",
    purpose: "model",
    protectedData: true,
  };

  test("the first refusal wins and is named", async () => {
    const verdict = await checkEgress(
      [
        { name: "ok", check: () => ({ allow: true }) },
        {
          name: "no-phi",
          check: (r) =>
            r.protectedData
              ? { allow: false, reason: "protected data" }
              : { allow: true },
        },
      ],
      request,
    );
    expect(verdict).toEqual({ allow: false, reason: "no-phi: protected data" });
  });

  test("allows when every control does", async () => {
    expect(await checkEgress([], request)).toEqual({ allow: true });
  });

  test("a control that throws fails closed", async () => {
    await expect(
      checkEgress(
        [
          {
            name: "broken",
            check: () => {
              throw new Error("policy service down");
            },
          },
        ],
        request,
      ),
    ).rejects.toThrow("policy service down");
  });
});
