import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  DEFAULT_INSTALLATION_URL,
  installationUrl,
  loginUrl,
} from "../src/hosted";
import { UserClient, writeSession } from "../src/session";

describe("which installation to sign in to", () => {
  it("uses OpenHI's hosted Kado when there is no --url or KADO_HOST", () => {
    expect(DEFAULT_INSTALLATION_URL).toBe("https://api.kado.openhi.org");
    expect(loginUrl(undefined, {})).toBe("https://api.kado.openhi.org");
  });

  it("uses --url", () => {
    expect(loginUrl("https://api.kado.example.com/", {})).toBe(
      "https://api.kado.example.com",
    );
  });

  it("uses KADO_HOST, a hostname or a URL", () => {
    expect(loginUrl(undefined, { KADO_HOST: "api.kado.example.com" })).toBe(
      "https://api.kado.example.com",
    );
    expect(loginUrl(undefined, { KADO_HOST: "http://localhost:3000/" })).toBe(
      "http://localhost:3000",
    );
  });

  it("lets --url win over KADO_HOST", () => {
    expect(
      loginUrl("https://one.example.com", { KADO_HOST: "two.example.com" }),
    ).toBe("https://one.example.com");
    expect(installationUrl("two.example.com")).toBe("https://two.example.com");
  });
});

describe("later commands", () => {
  it("reuse the installation saved in the session", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-login-"));
    try {
      await expect(UserClient.connect(home)).rejects.toThrow(
        "not signed in; run kado auth login",
      );
      await writeSession(
        {
          url: "https://api.kado.example.com",
          token: "kus_test.session",
          login: "alice",
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
        home,
      );
      const client = await UserClient.connect(home);
      expect(client.session.url).toBe("https://api.kado.example.com");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
