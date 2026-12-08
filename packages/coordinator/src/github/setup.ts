import type { GitHubApp } from "./app";
import { appGaps, webhookUrl } from "./manifest";

interface AppInfo {
  slug: string;
  name: string;
  html_url: string;
  owner: { login: string; type: string } | null;
  permissions?: Record<string, string>;
  events?: Array<string>;
}

interface Installation {
  id: number;
  account: { login: string; type: string };
  repository_selection: string;
  suspended_at?: string | null;
}

export interface SetupCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Point the App's webhook at this installation with the given secret, through
 * the App's own API. Permissions and events can only change in its settings.
 */
export const configureAppWebhook = async (
  app: GitHubApp,
  installationUrl: string,
  secret: string,
) => {
  await app.appRequest("PATCH", "/app/hook/config", {
    url: webhookUrl(installationUrl),
    content_type: "json",
    insecure_ssl: "0",
    secret,
  });
};

/**
 * Everything that has to be true for the GitHub loop to work, as checks a
 * person can act on. Never includes a secret.
 */
export const checkAppSetup = async (args: {
  app: GitHubApp;
  installationUrl: string;
  accountLogin: string;
  expectedOwner?: string;
}): Promise<Array<SetupCheck>> => {
  const { app } = args;
  const checks: Array<SetupCheck> = [];

  const info = await app.appRequest<AppInfo>("GET", "/app");
  const owner = info.owner?.login ?? "unknown";
  checks.push({
    name: "app",
    ok:
      !args.expectedOwner ||
      owner.toLowerCase() === args.expectedOwner.toLowerCase(),
    detail: `${info.name} (${info.slug}) owned by ${owner}`,
  });

  const hook = await app.appRequest<{ url?: string; content_type?: string }>(
    "GET",
    "/app/hook/config",
  );
  const wanted = webhookUrl(args.installationUrl);
  checks.push({
    name: "webhook",
    ok: hook.url === wanted && hook.content_type === "json",
    detail:
      hook.url === wanted
        ? `delivers to ${hook.url}`
        : `delivers to ${hook.url ?? "nowhere"}; expected ${wanted}`,
  });

  const gaps = appGaps(info);
  checks.push({
    name: "permissions",
    ok: gaps.permissions.length === 0,
    detail:
      gaps.permissions.length === 0
        ? "all granted"
        : `missing ${gaps.permissions.join(", ")}`,
  });
  checks.push({
    name: "events",
    ok: gaps.events.length === 0,
    detail:
      gaps.events.length === 0
        ? "all subscribed"
        : `not subscribed to ${gaps.events.join(", ")}`,
  });

  const installations = await app.appRequest<Array<Installation>>(
    "GET",
    "/app/installations",
  );
  const describe = (i: Installation) =>
    `${i.account.login} (${i.repository_selection} repositories${i.suspended_at ? ", suspended" : ""})`;
  const served = installations.filter(
    (i) => app.serves(i.account.login) && !i.suspended_at,
  );
  const outside = installations.filter((i) => !app.serves(i.account.login));
  checks.push({
    name: "installations",
    ok: served.length > 0,
    detail:
      served.length > 0
        ? served.map(describe).join(", ")
        : `not installed for an account Kado serves; install it at ${info.html_url}/installations/new`,
  });
  if (app.skippedRepositories.length > 0) {
    checks.push({
      name: "skipped repositories",
      ok: true,
      detail: app.skippedRepositories.join(", "),
    });
  }
  checks.push({
    name: "other installations",
    ok: outside.length === 0,
    detail:
      outside.length === 0
        ? "none"
        : `${outside.map(describe).join(", ")}: their events are ignored; remove them and make the App private`,
  });

  for (const installation of served) {
    // A personal account has no members: Kado is a collaborator on each
    // repository it's assigned in, and its boards are out of an app's reach.
    if (installation.account.type !== "Organization") {
      checks.push({
        name: `account on ${installation.account.login}`,
        ok: true,
        detail: `personal account: inviting ${args.accountLogin} as a collaborator on each repository is optional (it lets issues be assigned to it; without it, use the start label or mention @${args.accountLogin}); project boards need an organization`,
      });
      continue;
    }
    const status = await app.status(
      installation.id,
      "GET",
      `/orgs/${installation.account.login}/members/${encodeURIComponent(args.accountLogin)}`,
    );
    checks.push({
      name: `account in ${installation.account.login}`,
      ok: status === 204,
      detail:
        status === 204
          ? `${args.accountLogin} is a member, so issues can be assigned to it`
          : `${args.accountLogin} is not a member. Inviting it is optional: without it, start work with the start label or by mentioning @${args.accountLogin} in an issue; invite it to assign issues to it`,
    });
  }

  return checks;
};
