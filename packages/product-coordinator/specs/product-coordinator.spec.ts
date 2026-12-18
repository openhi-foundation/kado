import {
  BUILT_IN_BOARD_KINDS,
  BUILT_IN_MODEL_PROVIDERS,
  Coordinator,
  DEFAULT_MEMORY_PROVIDER,
  mergeRoles,
} from "@kado/coordinator";
import { defineProduct } from "@kado/product";
import { BUILT_IN_ROLES, type RoleDefinition } from "@kado/protocol";
import { describe, expect, test } from "bun:test";
import {
  boardAdaptersOf,
  coordinatorOptionsOf,
  memoryPolicyOf,
  memoryProvidersOf,
  modelProvidersOf,
} from "../src";

const role = (name: string): RoleDefinition => ({
  name,
  displayName: "Designer",
  description: "Designs things",
  size: "small",
  agents: [],
  needs: [],
  machine: true,
  instructions: "",
  source: "product",
});

const memory = (name: string) => ({
  name,
  capabilities: { retrieve: true, write: true, delete: true },
  provider: {} as never,
});

describe("composition", () => {
  test("memoryProvidersOf returns the product's providers", () => {
    const m = memory("vault");
    const product = defineProduct({ name: "acme", memoryProviders: [m] });
    expect(memoryProvidersOf(product)).toEqual([m]);
  });

  test("a product's roles join the built-ins and an org can still override them", () => {
    const product = defineProduct({ name: "acme", roles: [role("designer")] });
    const { productRoles } = coordinatorOptionsOf(product);
    const merged = mergeRoles({ roles: [] }, [
      ...BUILT_IN_ROLES,
      ...(productRoles ?? []),
    ]);
    expect(merged.roles.map((r) => r.name)).toContain("designer");
    expect(merged.roles.length).toBe(BUILT_IN_ROLES.length + 1);
  });

  test("an org's own role of the same name overrides the product's", () => {
    const product = defineProduct({ name: "acme", roles: [role("designer")] });
    const base = [
      ...BUILT_IN_ROLES,
      ...(coordinatorOptionsOf(product).productRoles ?? []),
    ];
    const merged = mergeRoles(
      {
        roles: [
          {
            name: "designer",
            text: [
              "---",
              "description: Org's designer",
              "size: small",
              "---",
              "Org rules.",
            ].join("\n"),
          },
        ],
      },
      base,
    );
    const designer = merged.roles.find((r) => r.name === "designer");
    expect(designer?.description).toBe("Org's designer");
    expect(merged.roles.length).toBe(BUILT_IN_ROLES.length + 1);
  });

  test("a product can't take the coordinator's default memory provider name", () => {
    expect(() =>
      defineProduct({
        name: "acme",
        memoryProviders: [memory(DEFAULT_MEMORY_PROVIDER)],
      }),
    ).toThrow("can't replace");
  });
});

describe("the Coordinator's product roles", () => {
  const client = {} as never;
  const make = (productRoles: Array<RoleDefinition>) =>
    new Coordinator({
      client,
      tableName: "t",
      artifacts: {} as never,
      productRoles,
    });

  test("rejects a built-in's name and a repeated product role", () => {
    expect(() => make([role(BUILT_IN_ROLES[0].name)])).toThrow("clashes");
    expect(() => make([role("designer"), role("designer")])).toThrow("clashes");
    expect(() => make([role("designer")])).not.toThrow();
  });
});

describe("board adapters", () => {
  const adapter = (kind: string) => ({
    kind,
    create: () => ({ kind, deliver: async () => {} }),
  });

  test("boardAdaptersOf returns the product's adapters", () => {
    const a = adapter("trello");
    const product = defineProduct({ name: "acme", boardAdapters: [a] });
    expect(boardAdaptersOf(product)).toEqual([a]);
  });

  test("the product package refuses every kind the coordinator ships", () => {
    for (const kind of BUILT_IN_BOARD_KINDS) {
      expect(() =>
        defineProduct({ name: "acme", boardAdapters: [adapter(kind)] }),
      ).toThrow("would replace");
    }
  });
});

describe("regulated deployments", () => {
  test("carries model providers, and composes audit hooks", async () => {
    const seen: Array<string> = [];
    const product = defineProduct({
      name: "acme",
      modelProviders: [{ name: "inside", create: () => ({}) as never }],
      audit: [() => void seen.push("a"), () => void seen.push("b")],
    });
    expect(modelProvidersOf(product).map((m) => m.name)).toEqual(["inside"]);
    await memoryPolicyOf(product).audit?.({} as never);
    expect(seen).toEqual(["a", "b"]);
    const sampleEvent = {
      at: "2026-12-16T00:00:00.000Z",
      action: "read" as const,
      outcome: "allowed" as const,
      store: "tasks",
      owner: "acme",
      operation: "getTask",
      protectedData: true,
    };
    await coordinatorOptionsOf(product).audit?.(sampleEvent);
    expect(seen).toEqual(["a", "b", "a", "b"]);
    const onForgetFollowUpError = () => undefined;
    const policy = memoryPolicyOf(product, undefined, {
      defaultProtectedData: true,
      onForgetFollowUpError,
    });
    expect(policy.defaultProtectedData).toBe(true);
    expect(policy.onForgetFollowUpError).toBe(onForgetFollowUpError);
    expect(memoryPolicyOf(product).defaultProtectedData).toBeUndefined();
  });
});

describe("model providers", () => {
  test("the product package refuses every name the coordinator ships", () => {
    for (const name of BUILT_IN_MODEL_PROVIDERS) {
      expect(() =>
        defineProduct({
          name: "acme",
          modelProviders: [{ name, create: () => ({}) as never }],
        }),
      ).toThrow("would replace");
    }
  });
});
