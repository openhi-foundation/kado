import { describe, expect, it } from "bun:test";
import { checkAppSetup, type GitHubApp } from "../src";

const appWith = (accountType: string, memberStatus: number) =>
  ({
    appRequest: async (_method: string, path: string) => {
      if (path === "/app") {
        return {
          slug: "kado-bot",
          name: "Kado",
          html_url: "https://github.com/apps/kado-bot",
          owner: { login: "acme", type: "Organization" },
        };
      }
      if (path === "/app/hook/config") return {};
      return [
        {
          id: 1,
          account: { login: "acme", type: accountType },
          repository_selection: "all",
        },
      ];
    },
    serves: () => true,
    skippedRepositories: [],
    status: async () => memberStatus,
  }) as unknown as GitHubApp;

const check = async (accountType: string, memberStatus: number) =>
  (
    await checkAppSetup({
      app: appWith(accountType, memberStatus),
      installationUrl: "https://kado.example.com",
      accountLogin: "kado-bot",
    })
  ).find((c) => c.name.startsWith("account "))!;

describe("setup checks", () => {
  it("says the account's invite is optional, with the label or a mention instead", async () => {
    const missing = await check("Organization", 404);
    expect(missing.ok).toBe(false);
    expect(missing.detail).toContain("optional");
    expect(missing.detail).toContain("start label");
    expect(missing.detail).toContain("@kado-bot");
    const personal = await check("User", 404);
    expect(personal.detail).toContain("optional");
    expect(personal.detail).toContain("start label");
  });

  it("is plain when the account is a member", async () => {
    expect((await check("Organization", 204)).ok).toBe(true);
  });
});
