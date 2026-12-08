import { generateKeyPairSync } from "node:crypto";
import {
  APP_EVENTS,
  APP_PERMISSIONS,
  checkAppSetup,
  configureAppWebhook,
  GitHubApp,
} from "@kado/coordinator";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { FakeGitHub } from "../src";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const INSTALLATION_URL = "https://abc.execute-api.us-east-1.amazonaws.com";

let github: FakeGitHub;

beforeEach(async () => {
  github = new FakeGitHub();
  await github.start();
});

afterEach(async () => {
  await github.stop();
});

const app = () =>
  new GitHubApp({
    appId: "1",
    appSlug: "kado",
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    webhookSecret: "s",
    accountLogin: "Kado",
    apiUrl: github.url,
    allowedOwners: ["acme"],
  });

const byName = (checks: Awaited<ReturnType<typeof checkAppSetup>>) =>
  Object.fromEntries(checks.map((c) => [c.name, c]));

describe("GitHub App setup", () => {
  it("points the webhook at the installation with the new secret", async () => {
    await configureAppWebhook(app(), `${INSTALLATION_URL}/`, "new-secret");
    expect(github.hookConfig).toMatchObject({
      url: `${INSTALLATION_URL}/v1/ingress/github`,
      content_type: "json",
      insecure_ssl: "0",
      secret: "new-secret",
    });
    const patch = github.requests.find((r) => r.method === "PATCH");
    expect(patch?.authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/);
  });

  it("lists what a transferred App still needs, without secrets", async () => {
    github.app.permissions = {
      issues: "write",
      contents: "read",
      metadata: "read",
    };
    github.app.events = ["issues", "issue_comment"];
    const checks = byName(
      await checkAppSetup({
        app: app(),
        installationUrl: INSTALLATION_URL,
        accountLogin: "Kado",
        expectedOwner: "openhi-foundation",
      }),
    );
    expect(checks.app.ok).toBe(true);
    expect(checks.webhook.ok).toBe(false);
    expect(checks.permissions.detail).toContain("contents: write");
    expect(checks.permissions.detail).not.toContain("issues:");
    expect(checks.events.detail).toContain("pull_request_review_comment");
    expect(checks["account in acme"]).toMatchObject({ ok: false });
    expect(JSON.stringify(checks)).not.toContain("BEGIN");
  });

  it("passes once everything is in place", async () => {
    github.app.permissions = { ...APP_PERMISSIONS };
    github.app.events = [...APP_EVENTS];
    github.members.add("Kado");
    await configureAppWebhook(app(), INSTALLATION_URL, "x");
    const checks = await checkAppSetup({
      app: app(),
      installationUrl: INSTALLATION_URL,
      accountLogin: "Kado",
      expectedOwner: "openhi-foundation",
    });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
  });

  it("lists installations it does not serve and skips suspended ones", async () => {
    github.installations.push(
      {
        id: 7,
        account: { login: "fm3der", type: "Organization" },
        repository_selection: "selected",
      },
      {
        id: 8,
        account: { login: "globex", type: "Organization" },
        repository_selection: "all",
        suspended_at: "2026-05-03T19:57:13Z",
      } as never,
    );
    const checks = byName(
      await checkAppSetup({
        app: app(),
        installationUrl: INSTALLATION_URL,
        accountLogin: "Kado",
      }),
    );
    expect(checks.installations).toMatchObject({
      ok: true,
      detail: "acme (selected repositories)",
    });
    expect(checks["other installations"].ok).toBe(false);
    expect(checks["other installations"].detail).toContain(
      "fm3der (selected repositories)",
    );
    expect(checks["other installations"].detail).toContain(
      "globex (all repositories, suspended)",
    );
    // Membership is only checked where Kado serves.
    expect(github.requests.some((r) => r.path.includes("/orgs/fm3der/"))).toBe(
      false,
    );
    expect(
      github.requests.some(
        (r) => r.path.includes("access_tokens") && r.path.includes("/8/"),
      ),
    ).toBe(false);
  });

  it("flags an App still owned by someone else", async () => {
    github.app.owner = { login: "someone", type: "User" };
    const checks = byName(
      await checkAppSetup({
        app: app(),
        installationUrl: INSTALLATION_URL,
        accountLogin: "Kado",
        expectedOwner: "openhi-foundation",
      }),
    );
    expect(checks.app).toMatchObject({ ok: false });
    expect(checks.app.detail).toContain("owned by someone");
  });
});
