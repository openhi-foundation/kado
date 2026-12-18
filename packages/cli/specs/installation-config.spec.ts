import { describe, expect, it } from "bun:test";
import { PROTOCOL_VERSION, type AuthConfig } from "@kado/protocol";
import {
  checkVersions,
  fetchAuthConfig,
  refuseOperatorOnCloud,
  requireFeature,
  visibleCommands,
} from "../src/installation-config";
import { signIn } from "../src/session";

const config = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  name: "Corp Kado",
  signIn: { method: "github", deviceStart: "/v1/auth/device" },
  apiVersion: { min: 1, max: PROTOCOL_VERSION },
  features: ["chat"],
  hosted: false,
  ...over,
});

const answering = (status: number, body: unknown): typeof fetch =>
  (async () =>
    new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("asking an installation what it is", () => {
  it("reads its config", async () => {
    expect(
      await fetchAuthConfig("https://k.example", answering(200, config())),
    ).toEqual(config());
  });

  it("treats an installation with no endpoint as an older one, not an error", async () => {
    expect(
      await fetchAuthConfig("https://k.example", answering(404, {})),
    ).toBeUndefined();
  });

  it("says plainly when it can't reach it or it isn't a Kado", async () => {
    const down = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    await expect(fetchAuthConfig("https://k.example", down)).rejects.toThrow(
      "can't reach https://k.example (connection refused)",
    );
    await expect(
      fetchAuthConfig("https://k.example", answering(200, { hello: 1 })),
    ).rejects.toThrow("didn't answer like a Kado installation");
    await expect(
      fetchAuthConfig("https://k.example", answering(500, {})),
    ).rejects.toThrow("answered 500");
  });
});

describe("versions", () => {
  it("agree inside the installation's range", () => {
    expect(checkVersions(config()).ok).toBe(true);
  });

  it("tell a too-old kado to update kado", () => {
    const v = checkVersions(config({ apiVersion: { min: 5, max: 6 } }), 3);
    expect(v).toEqual({
      ok: false,
      message:
        "Corp Kado needs a newer kado (API 5+, this one speaks 3): run kado update",
    });
  });

  it("tell a too-new kado to update the installation", () => {
    const v = checkVersions(config({ apiVersion: { min: 1, max: 2 } }), 4);
    expect(v.ok).toBe(false);
    expect((v as { message: string }).message).toContain(
      "ask its operator to update the installation",
    );
  });
});

describe("features", () => {
  it("passes one the installation lists, and one an older installation never listed", () => {
    expect(() => requireFeature(config(), "chat")).not.toThrow();
    expect(() => requireFeature(undefined, "gfl-workflows")).not.toThrow();
  });

  it("says a missing one isn't available in this installation", () => {
    expect(() => requireFeature(config(), "builtin-contextnest")).toThrow(
      "the built-in ContextNest nest is not available in this installation",
    );
    expect(() => requireFeature(config(), "gfl-workflows")).toThrow(
      "GFL workflows is not available in this installation",
    );
    expect(() => requireFeature(config(), "teleport")).toThrow(
      "teleport is not available in this installation",
    );
  });
});

describe("operator commands", () => {
  it("are refused against Kado Cloud, by its config or by its address", () => {
    expect(() =>
      refuseOperatorOnCloud(
        "org list",
        "https://x.example",
        config({ hosted: true }),
        {},
      ),
    ).toThrow("kado org list is an operator command");
    expect(() =>
      refuseOperatorOnCloud(
        "org list",
        "https://api.kado.openhi.org",
        undefined,
        {},
      ),
    ).toThrow("Kado Cloud");
  });

  it("run against a self-hosted installation, or for Kado's own operators", () => {
    expect(() =>
      refuseOperatorOnCloud(
        "org list",
        "https://kado.corp.example",
        config(),
        {},
      ),
    ).not.toThrow();
    expect(() =>
      refuseOperatorOnCloud(
        "org list",
        "https://api.kado.openhi.org",
        undefined,
        {
          KADO_CLOUD_OPERATOR: "1",
        },
      ),
    ).not.toThrow();
  });
});

describe("--help", () => {
  const cloud = { url: "https://api.kado.openhi.org" };
  const corp = { url: "https://kado.corp.example", config: config() };

  it("shows everything to someone not signed in", () => {
    expect(visibleCommands({ operates: false })("pool")).toBe(true);
  });

  it("shows a Kado Cloud user only the user commands", () => {
    const show = visibleCommands({ signedInTo: cloud, operates: true });
    expect(show("chat")).toBe(true);
    expect(show("pool")).toBe(false);
    expect(show("init")).toBe(false);
  });

  it("shows a self-hosted operator everything, and their users the user commands and setup", () => {
    expect(visibleCommands({ signedInTo: corp, operates: true })("pool")).toBe(
      true,
    );
    const user = visibleCommands({ signedInTo: corp, operates: false });
    expect(user("pool")).toBe(false);
    expect(user("chat")).toBe(true);
    expect(user("deploy")).toBe(true);
  });
});

describe("signing in as the installation says", () => {
  it("uses the endpoints in its config", async () => {
    const paths: Array<string> = [];
    const fetcher = (async (input: URL) => {
      paths.push(input.pathname);
      return new Response(
        JSON.stringify(
          input.pathname === "/sso/start"
            ? {
                deviceCode: "d",
                userCode: "AB-CD",
                verificationUri: "u",
                verificationUriComplete: "https://k.example/go",
                expiresIn: 60,
                interval: 1,
              }
            : {
                status: "approved",
                token: "kus_t",
                login: "alice",
                expiresAt: "2030-01-01T00:00:00.000Z",
              },
        ),
      );
    }) as unknown as typeof fetch;
    const got = await signIn({
      url: "https://k.example",
      config: config({
        signIn: {
          method: "github",
          deviceStart: "/sso/start",
          deviceToken: "/sso/token",
        },
      }),
      show: () => undefined,
      fetcher,
      sleep: async () => undefined,
    });
    expect(paths).toEqual(["/sso/start", "/sso/token"]);
    expect(got.login).toBe("alice");
    expect(got.config?.name).toBe("Corp Kado");
  });
});

describe("sign-in paths stay on the installation", () => {
  for (const hostile of [
    "https://evil.example/steal",
    "//evil.example/steal",
    "device",
    "/\t/evil.example/x",
    "/\n/evil.example/x",
    "/ok path",
  ]) {
    it(`rejects a config whose deviceStart is ${hostile}`, async () => {
      const bad = config({
        signIn: { method: "github", deviceStart: hostile },
      });
      await expect(
        fetchAuthConfig("https://k.example", answering(200, bad)),
      ).rejects.toThrow("didn't answer like a Kado installation");
    });
  }

  it("rejects a config whose deviceToken leaves the origin", async () => {
    const bad = config({
      signIn: { method: "github", deviceToken: "//evil.example/t" },
    });
    await expect(
      fetchAuthConfig("https://k.example", answering(200, bad)),
    ).rejects.toThrow("didn't answer like a Kado installation");
  });
});
