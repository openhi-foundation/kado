import { nestKeyId, keyAccountOf } from "@kado/coordinator";
import { describe, expect, test } from "bun:test";
import { connectNest, pruneNestKeys, type NestDeps } from "../src/connect-nest";

const URL_A = "https://a.example.org";
const URL_B = "https://b.example.org";

const setup = (
  put: (body: Record<string, unknown>) => unknown,
  connections: Array<Record<string, unknown>> = [],
) => {
  const keys: Record<string, string> = {};
  const printed: Array<unknown> = [];
  const calls: Array<Array<string>> = [];
  const deps: NestDeps = {
    admin: {
      call: (async (method: string, path: string, body?: unknown) => {
        calls.push([method, path]);
        if (method === "GET") return { id: "org", seeded: true, connections };
        return put(body as Record<string, unknown>);
      }) as NestDeps["admin"]["call"],
    },
    secret: {
      change: async (id, key) => {
        const was = keys[id];
        if (key === undefined) delete keys[id];
        else keys[id] = key;
        return was;
      },
      prune: async (prefix, keep) => {
        for (const id of Object.keys(keys)) {
          if (id.startsWith(prefix) && id !== keep) delete keys[id];
        }
      },
    },
    print: (v) => printed.push(v),
    path: (ref, rest = "") => `/o/${ref}${rest}`,
  };
  return { deps, keys, printed, calls };
};

const req = (url: string, key = "k1") => ({
  ref: "org",
  provider: "openhi",
  account: "main",
  url,
  key,
  capabilities: [],
});

describe("kado org connect openhi", () => {
  test("keeps the key under the openhi namespace and prunes other URLs' keys", async () => {
    const id = nestKeyId("org", keyAccountOf("openhi", "main"), URL_A);
    const old = nestKeyId("org", keyAccountOf("openhi", "main"), URL_B);
    const s = setup(
      (body) => ({ ...body, status: "active" }),
      [{ provider: "openhi", accountId: "main", url: URL_A }],
    );
    s.keys[old] = "old";
    expect(await connectNest(s.deps, req(URL_A))).toBeDefined();
    expect(s.keys).toEqual({ [id]: "k1" });
    expect(id).toContain("openhi:main");
  });

  test("a refused connection puts the replaced key back and leaves none", async () => {
    const id = nestKeyId("org", keyAccountOf("openhi", "main"), URL_A);
    const s = setup(() => {
      throw new Error("that URL isn't allowed");
    });
    s.keys[id] = "previous";
    await expect(connectNest(s.deps, req(URL_A, "new"))).rejects.toThrow(
      "isn't allowed",
    );
    expect(s.keys[id]).toBe("previous");
  });

  test("a failed connection rolls back to the earlier URL", async () => {
    const before = {
      provider: "openhi",
      accountId: "main",
      url: URL_B,
      capabilities: [],
    };
    const puts: Array<Record<string, unknown>> = [];
    const s = setup(
      (body) => {
        puts.push(body);
        return body.url === URL_A
          ? { ...body, status: "failed", lastError: "no" }
          : { ...body, status: "active" };
      },
      [before],
    );
    expect(await connectNest(s.deps, req(URL_A))).toBeUndefined();
    expect(Object.keys(s.keys)).toEqual([]);
    expect(puts.map((p) => p.url)).toEqual([URL_A, URL_B]);
    expect(s.printed).toContain(`The nest is connected at ${URL_B} again.`);
    process.exitCode = 0;
  });

  test("disconnect prunes every key of the label", async () => {
    const s = setup(() => ({}));
    s.keys[nestKeyId("org", keyAccountOf("openhi", "main"), URL_A)] = "a";
    s.keys[nestKeyId("org", keyAccountOf("mcp", "main"), URL_A)] = "m";
    await pruneNestKeys(s.deps, "org", "openhi", "main");
    expect(Object.values(s.keys)).toEqual(["m"]);
  });
});
