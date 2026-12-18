import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  ToolConfigError,
  ToolRegistry,
  ToolRegistryError,
  type ToolEntry,
} from "../src";

const apiKey = z.object({
  apiKeyRef: z.string().regex(/^secret:.+/),
  region: z.string(),
});

const tool = (name: string, configSchema?: z.ZodType): ToolEntry => ({
  name,
  ...(configSchema ? { configSchema } : {}),
});

describe("ToolRegistry", () => {
  test("registers, looks up and lists tools by name", () => {
    const registry = new ToolRegistry();
    const alpha = { ...tool("alpha"), description: "first" };
    const beta = tool("beta");

    registry.register(alpha);
    registry.register(beta);

    expect(registry.get("alpha")).toEqual(alpha);
    expect(registry.has("beta")).toBe(true);
    expect(registry.has("missing")).toBe(false);
    expect(registry.list()).toEqual([alpha, beta]);
    expect(registry.names()).toEqual(["alpha", "beta"]);
    expect(registry.get("missing")).toBeUndefined();
    expect(() => registry.require("missing")).toThrow(ToolRegistryError);
  });

  test("registers from a name and a definition", () => {
    const registry = new ToolRegistry();
    registry.register("gamma", { configSchema: apiKey });

    expect(registry.get("gamma")?.name).toBe("gamma");
    expect(registry.get("gamma")?.configSchema).toBe(apiKey);
  });

  test("rejects a second tool under an existing name", () => {
    const registry = new ToolRegistry([tool("alpha")]);

    expect(() => registry.register(tool("alpha"))).toThrow(
      "tool alpha is already registered",
    );
    expect(registry.list().map((t) => t.name)).toEqual(["alpha"]);
  });

  test("de-registers a tool by name, and forgets its config", () => {
    const registry = new ToolRegistry([tool("alpha", z.any()), tool("beta")]);
    registry.setConfig("alpha", { token: "a" });

    expect(registry.unregister("alpha")).toBe(true);
    expect(registry.unregister("alpha")).toBe(false);
    expect(registry.get("alpha")).toBeUndefined();
    expect(registry.getConfig("alpha")).toBeUndefined();
    expect(registry.list().map((t) => t.name)).toEqual(["beta"]);
  });

  test("validates configuration against the tool's schema when set", () => {
    const registry = new ToolRegistry([
      tool("alpha", apiKey),
      tool("beta", apiKey),
    ]);

    registry.setConfig("alpha", { apiKeyRef: "secret:a", region: "us" });
    expect(registry.getConfig("alpha")).toEqual({
      apiKeyRef: "secret:a",
      region: "us",
    });

    expect(() =>
      registry.setConfig("beta", { apiKeyRef: "plain", region: "us" }),
    ).toThrow(ToolConfigError);
    expect(() =>
      registry.setConfig("beta", { apiKeyRef: "secret:b", region: 7 }),
    ).toThrow(ToolConfigError);
    // A rejected configuration never replaces the good one.
    expect(registry.getConfig("beta")).toBeUndefined();
  });

  test("updates a tool's configuration through the registry", () => {
    const registry = new ToolRegistry([
      tool("alpha", z.object({ apiKeyRef: z.string(), region: z.string() })),
    ]);
    registry.setConfig("alpha", { apiKeyRef: "secret:a", region: "us" });

    registry.updateConfig("alpha", { region: "eu" });

    expect(registry.getConfig("alpha")).toEqual({
      apiKeyRef: "secret:a",
      region: "eu",
    });
    expect(() => registry.updateConfig("alpha", { region: 1 })).toThrow(
      ToolConfigError,
    );
    expect(registry.getConfig("alpha")).toEqual({
      apiKeyRef: "secret:a",
      region: "eu",
    });
  });

  test("keeps one tool's configuration isolated from another's", () => {
    const registry = new ToolRegistry([
      tool("alpha", z.any()),
      tool("beta", z.any()),
    ]);

    registry.setConfig("alpha", { token: "a", nested: { value: 1 } });
    registry.setConfig("beta", { token: "b" });
    registry.setConfig("alpha", { token: "a2", nested: { value: 2 } });

    expect(registry.getConfig("alpha")).toEqual({
      token: "a2",
      nested: { value: 2 },
    });
    expect(registry.getConfig("beta")).toEqual({ token: "b" });

    registry.clearConfig("alpha");
    expect(registry.getConfig("alpha")).toBeUndefined();
    expect(registry.getConfig("beta")).toEqual({ token: "b" });
  });

  test("rejects configuration for a tool that declares no schema", () => {
    const registry = new ToolRegistry([tool("alpha")]);

    expect(() => registry.setConfig("alpha", { anything: 1 })).toThrow(
      ToolConfigError,
    );
    expect(registry.getConfig("alpha")).toBeUndefined();
  });

  test("rejects names that are not canonical", () => {
    const registry = new ToolRegistry();
    for (const name of ["", " ", "Alpha", "1alpha", "a b", "-a"]) {
      expect(() => registry.register(tool(name))).toThrow(ToolRegistryError);
    }
  });

  test("holds a frozen copy of what was registered", () => {
    const registry = new ToolRegistry();
    const entry = { name: "alpha", configSchema: apiKey as z.ZodType };
    registry.register(entry);
    entry.configSchema = z.any();

    expect(registry.get("alpha")?.configSchema).toBe(apiKey);
    expect(Object.isFrozen(registry.get("alpha"))).toBe(true);
  });

  test("fails closed when a configuration cannot be copied", () => {
    const registry = new ToolRegistry([tool("alpha", z.any())]);

    expect(() => registry.setConfig("alpha", { run: () => 1 })).toThrow(
      ToolConfigError,
    );
    expect(registry.getConfig("alpha")).toBeUndefined();
  });

  test("configures through the registered name only", () => {
    const registry = new ToolRegistry([tool("alpha", apiKey)]);

    expect(() =>
      registry.setConfig("missing", { apiKeyRef: "secret:a" }),
    ).toThrow("no tool is registered as missing");
    expect(registry.getConfig("missing")).toBeUndefined();
  });
});
