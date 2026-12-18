import { describe, expect, it } from "bun:test";
import { PROTOCOL_VERSION } from "@kado/protocol";
import type { CliAccess } from "../src/access";
import type { CliChat } from "../src/cli-chat";
import type { Coordinator } from "../src/coordinator";
import { Router, type RouterOptions } from "../src/router";

const router = (extra: Partial<RouterOptions> = {}) =>
  new Router({
    coordinator: {} as Coordinator,
    adminToken: async () => "admin",
    ...extra,
  });

const get = (r: Router, path: string, host = "kado.example.com") =>
  r.handle({ method: "GET", path, headers: { host } });

describe("GET /v1/auth/config", () => {
  it("is public and describes a bare installation", async () => {
    const res = await get(router(), "/v1/auth/config");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      name: "Kado",
      signIn: { method: "none" },
      apiVersion: { min: 1, max: PROTOCOL_VERSION },
      features: [],
      hosted: false,
      install: "curl -fsSL https://kado.example.com/install.sh | sh",
    });
  });

  it("says how to sign in and what it offers", async () => {
    const res = await get(
      router({
        access: {} as CliAccess,
        chat: {} as CliChat,
        builtInMemory: ["contextnest"],
        installation: {
          name: "Kado Cloud",
          hosted: true,
          features: ["gfl-workflows"],
        },
      }),
      "/v1/auth/config",
    );
    const body = res.body as Record<string, any>;
    expect(body.signIn).toEqual({
      method: "github",
      deviceStart: "/v1/auth/device",
      deviceToken: "/v1/auth/device/token",
    });
    expect(body.features).toEqual([
      "builtin-contextnest",
      "chat",
      "gfl-workflows",
    ]);
    expect(body.hosted).toBe(true);
    expect(body.name).toBe("Kado Cloud");
  });
});

describe("GET /install.sh", () => {
  it("fills in the installation's own host", async () => {
    const res = await get(router(), "/install.sh", "kado.corp.example");
    expect(res.status).toBe(200);
    expect(res.headers?.["content-type"]).toContain("shellscript");
    const script = String(res.body);
    expect(script).toContain("KADO_HOST='https://kado.corp.example'");
    expect(script).toContain('kado" login --url "$KADO_HOST"');
  });

  it("can't be made to run commands through the Host header", async () => {
    const res = await get(router(), "/install.sh", "x'; rm -rf ~; '");
    const script = String(res.body);
    expect(script).toContain(`KADO_HOST='https://x'\\''; rm -rf ~; '\\'''`);
    expect(script.split("\n")[1]).not.toContain("rm -rf");
  });
});
