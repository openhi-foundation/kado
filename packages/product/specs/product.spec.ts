import { join } from "node:path";
import { FakeAgent } from "@kado/agents";
import { BUILT_IN_ROLES, type RoleDefinition } from "@kado/protocol";
import { describe, expect, test } from "bun:test";
import {
  type Control,
  ProductError,
  defineProduct,
  egressHostsOf,
  engineRegistryOf,
  runControls,
  writeToolsOf,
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

describe("defineProduct", () => {
  test("an empty product is valid", () => {
    expect(defineProduct({ name: "acme" }).roles).toEqual([]);
  });

  test("rejects a bad name, a duplicate and a Kado built-in", () => {
    expect(() => defineProduct({ name: "Acme!" })).toThrow(ProductError);
    expect(() =>
      defineProduct({ name: "acme", roles: [role("a"), role("a")] }),
    ).toThrow("two roles named a");
    expect(() =>
      defineProduct({ name: "acme", roles: [role(BUILT_IN_ROLES[0].name)] }),
    ).toThrow("built-in");
    expect(() =>
      defineProduct({
        name: "acme",
        memoryProviders: [
          {
            name: "dynamodb",
            capabilities: { retrieve: true, write: true, delete: true },
            provider: {} as never,
          },
        ],
      }),
    ).toThrow("can't replace");
  });
});

describe("defineProduct checks", () => {
  const memory = (name: string) => ({
    name,
    capabilities: { retrieve: true, write: true, delete: true },
    provider: {} as never,
  });

  test("rejects a built-in engine id", () => {
    const engine = { ...new FakeAgent(), id: "claude" } as never;
    expect(() => defineProduct({ name: "acme", engines: [engine] })).toThrow(
      ProductError,
    );
  });

  test("wraps an invalid role in ProductError", () => {
    const bad = { ...role("x"), size: "gigantic" } as never;
    expect(() => defineProduct({ name: "acme", roles: [bad] })).toThrow(
      ProductError,
    );
  });

  test("rejects duplicate tool names in a connector", () => {
    const tool = { name: "t", description: "d", access: "read" as const };
    expect(() =>
      defineProduct({
        name: "acme",
        connectors: [{ name: "c", tools: [tool, tool] }],
      }),
    ).toThrow("two tools named t");
  });

  test("rejects duplicates in every kind", () => {
    const control = { name: "c", check: () => ({ verdict: "allow" as const }) };
    expect(() =>
      defineProduct({ name: "acme", controls: [control, control] }),
    ).toThrow("two controls named c");
    expect(() =>
      defineProduct({
        name: "acme",
        connectors: [{ name: "c" }, { name: "c" }],
      }),
    ).toThrow("two connectors named c");
    expect(() =>
      defineProduct({
        name: "acme",
        memoryProviders: [memory("m"), memory("m")],
      }),
    ).toThrow("two memory providers named m");
    const fake = new FakeAgent();
    expect(() =>
      defineProduct({ name: "acme", engines: [fake, fake] }),
    ).toThrow("two engines");
  });

  test("copies and freezes what it's given", () => {
    const roles = [role("a")];
    const product = defineProduct({ name: "acme", roles });
    roles.push(role("b"));
    expect(product.roles.length).toBe(1);
    expect(Object.isFrozen(product.roles)).toBe(true);
    expect(Object.isFrozen(product.controls)).toBe(true);
    expect(Object.isFrozen(product.connectors)).toBe(true);
    expect(Object.isFrozen(product.memoryProviders)).toBe(true);
    expect(Object.isFrozen(product.engines)).toBe(true);
  });

  test("copies and freezes retention hooks", () => {
    const expired = () => true;
    const retention: { expired?: () => boolean } = { expired };
    const product = defineProduct({ name: "acme", retention });
    delete retention.expired;
    expect(product.retention.expired).toBe(expired);
    expect(Object.isFrozen(product.retention)).toBe(true);
  });
});

describe("composition", () => {
  test("engines join Kado's and can't reuse an id", () => {
    const fake = new FakeAgent();
    const product = defineProduct({ name: "acme", engines: [fake] });
    expect(engineRegistryOf(product).get(fake.id)).toBe(fake);
    expect(() => engineRegistryOf(product, {}, { includeFake: true })).toThrow(
      "already registered",
    );
  });

  test("controls run in order and the first refusal stops the action", async () => {
    const product = defineProduct({
      name: "acme",
      controls: [
        { name: "ok", check: () => ({ verdict: "allow" }) },
        {
          name: "no-rm",
          check: (a) =>
            a.subject.startsWith("rm")
              ? { verdict: "deny", reason: "no deleting" }
              : { verdict: "allow" },
        },
      ],
    });
    expect(
      await runControls(product, { kind: "command", subject: "ls" }),
    ).toEqual({
      verdict: "allow",
    });
    expect(
      await runControls(product, { kind: "command", subject: "rm -r" }),
    ).toEqual({
      verdict: "deny",
      reason: "no-rm: no deleting",
    });
  });

  test("controls after a refusal don't run, and async checks are awaited", async () => {
    let ran = false;
    const product = defineProduct({
      name: "acme",
      controls: [
        {
          name: "slow",
          check: async () => ({ verdict: "deny", reason: "later" }),
        },
        {
          name: "after",
          check: () => {
            ran = true;
            return { verdict: "allow" };
          },
        },
      ],
    });
    expect(await runControls(product, { kind: "tool", subject: "x" })).toEqual({
      verdict: "deny",
      reason: "slow: later",
    });
    expect(ran).toBe(false);
  });

  test("a hold stands unless a later control denies", async () => {
    const hold = {
      name: "hold",
      check: () => ({ verdict: "hold" as const, reason: "ask" }),
    };
    const deny = {
      name: "deny",
      check: () => ({ verdict: "deny" as const, reason: "no" }),
    };
    const action = { kind: "tool", subject: "x" };
    expect(await runControls({ controls: [hold] }, action)).toEqual({
      verdict: "hold",
      reason: "hold: ask",
    });
    expect(await runControls({ controls: [hold, deny] }, action)).toEqual({
      verdict: "deny",
      reason: "deny: no",
    });
  });

  test("a malformed control verdict denies and names the control", async () => {
    for (const answer of [{ allow: false }, { verdict: "maybe" }, undefined]) {
      const control = {
        name: "odd",
        check: () => answer,
      } as unknown as Control;
      const verdict = await runControls(
        { controls: [control] },
        { kind: "tool", subject: "x" },
      );
      expect(verdict.verdict).toBe("deny");
      expect(verdict.verdict === "deny" && verdict.reason).toContain("odd");
    }
  });

  test("names the connectors' write tools as an agent sees them", () => {
    const product = defineProduct({
      name: "acme",
      connectors: [
        {
          name: "tracker",
          tools: [
            { name: "get", description: "r", access: "read" },
            { name: "set", description: "w", access: "write" },
          ],
        },
      ],
    });
    expect(writeToolsOf(product)).toEqual(["mcp__tracker__set"]);
  });

  test("egress hosts are trimmed and lowercased before deduplicating", () => {
    const product = defineProduct({
      name: "acme",
      connectors: [{ name: "a", egress: [" A.Example.com ", "a.example.com"] }],
    });
    expect(egressHostsOf(product)).toEqual(["a.example.com"]);
  });

  test("connectors' hosts feed the egress allowlist", () => {
    const product = defineProduct({
      name: "acme",
      connectors: [
        { name: "a", egress: ["a.example.com"] },
        { name: "b", egress: ["a.example.com", "b.example.com"] },
      ],
    });
    expect(egressHostsOf(product)).toEqual(["a.example.com", "b.example.com"]);
  });
});

describe("egress hosts", () => {
  test("rejects anything but a plain hostname", () => {
    for (const host of [
      "*.example.com",
      "*",
      "10.0.0.1",
      "::1",
      "https://a.example.com",
      "a.example.com:8443",
      "a.example.com/path",
      "",
    ]) {
      expect(() =>
        defineProduct({
          name: "acme",
          connectors: [{ name: "a", egress: [host] }],
        }),
      ).toThrow(ProductError);
    }
  });
});

describe("worker side", () => {
  test("nothing in the package imports the coordinator", async () => {
    const files = Array.from(
      new Bun.Glob("**/*.ts").scanSync(join(__dirname, "../src")),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = await Bun.file(join(__dirname, "../src", file)).text();
      expect(text).not.toContain("@kado/coordinator");
    }
    const json = await Bun.file(join(__dirname, "../package.json")).json();
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
    ]) {
      expect(Object.keys(json[field] ?? {})).not.toContain("@kado/coordinator");
    }
  });
});

describe("board adapters", () => {
  const adapter = (kind: string) => ({
    kind,
    create: () => ({ kind, deliver: async () => {} }),
  });

  test("a product carries them", () => {
    const product = defineProduct({
      name: "acme",
      boardAdapters: [adapter("trello")],
    });
    expect(product.boardAdapters.map((b) => b.kind)).toEqual(["trello"]);
  });

  test("rejects a duplicate and a Kado kind", () => {
    expect(() =>
      defineProduct({
        name: "acme",
        boardAdapters: [adapter("a"), adapter("a")],
      }),
    ).toThrow("two board adapters named a");
    expect(() =>
      defineProduct({ name: "acme", boardAdapters: [adapter("github")] }),
    ).toThrow("would replace");
  });
});

describe("regulated deployments", () => {
  test("rejects a Kado model provider name and a repeated egress control", () => {
    expect(() =>
      defineProduct({
        name: "acme",
        modelProviders: [{ name: "bedrock", create: () => ({}) as never }],
      }),
    ).toThrow("would replace");
    expect(() =>
      defineProduct({
        name: "acme",
        modelProviders: [{ name: "Bedrock", create: () => ({}) as never }],
      }),
    ).toThrow("would replace");
    const control = { name: "c", check: () => ({ verdict: "allow" as const }) };
    expect(() =>
      defineProduct({ name: "acme", egressControls: [control, control] }),
    ).toThrow("two egress controls");
  });
});
