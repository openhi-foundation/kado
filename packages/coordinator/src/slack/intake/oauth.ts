import { linkUser } from "./link-user";
import type { Integration, IngressReply } from "../../ingress";
import type { SlackContext } from "./context";
import { ignore } from "./context";
import type { LinkState, SlackOnboarding } from "../onboarding";
import type { SlackInstall } from "../api";

const page = (status: number, text: string) => ({
  status,
  body: text,
  headers: { "content-type": "text/plain; charset=utf-8" },
});

type Query = Parameters<NonNullable<Integration["oauth"]>>[0];

export async function oauth(
  ctx: SlackContext,
  query: Query,
  normalize: Integration["normalize"],
): Promise<IngressReply["reply"]> {
  const signIn = ctx.people?.onboarding;
  const state = signIn?.state(query.state);

  if (state && signIn) {
    return githubReturn(ctx, { state, signIn, query, normalize });
  }

  return workspaceReturn(ctx, query);
}

function workspaceReturn(ctx: SlackContext, query: Query) {
  if (query.installation_id || query.setup_action) {
    return page(400, "That link has expired. Ask Kado for a new one in Slack.");
  }

  if (!query.code) {
    return page(400, "The install was canceled.");
  }

  return installWorkspace(ctx, query.code);
}

async function installWorkspace(ctx: SlackContext, code: string) {
  const result = await exchange(ctx, code);
  const team = result.team.id;

  // Without GitHub sign-in there's no onboarding, so only workspaces an
  // operator added may install.
  if (!ctx.people && !(await ctx.coordinator.getSlackWorkspace(team))) {
    ignore(ctx, "install from a workspace that is not served", { team });

    return page(
      403,
      `Kado isn't set up for ${workspaceName(result.team.name)} (${team}) yet. Ask whoever runs Kado to add it, then install again.`,
    );
  }

  await ctx.installs.put({
    team,
    teamName: result.team.name,
    botToken: result.access_token,
    botUserId: result.bot_user_id,
    appId: result.app_id,
    installedAt: ctx.now().toISOString(),
  });
  ctx.log({ msg: "kado.slack_installed", team });

  if (result.authed_user) {
    await ctx.people?.onboarding.start(
      team,
      result.authed_user.id,
      result.access_token,
    );
  }

  return {
    status: 302,
    body: "",
    headers: {
      "content-type": "text/plain",
      location: `https://slack.com/app_redirect?app=${result.app_id}&team=${team}`,
    },
  };
}

/** GitHub sent someone back with a link Kado signed. */
async function githubReturn(
  ctx: SlackContext,
  {
    state,
    signIn,
    query,
    normalize,
  }: {
    state: LinkState;
    signIn: SlackOnboarding;
    query: Query;
    normalize: Integration["normalize"];
  },
): Promise<IngressReply["reply"]> {
  const install = await ctx.installs.get(state.team);

  if (!install) {
    return page(400, "Kado isn't installed in that Slack workspace.");
  }

  if (state.kind === "install") {
    return installedOrg(signIn, state, { query, install });
  }

  if (!query.code) {
    return page(400, "Signing in was canceled.");
  }

  const login = await linkUser(
    ctx,
    { signIn, state, code: query.code, install },
    normalize,
  );

  return page(
    200,
    `Signed in as ${login}. You can close this tab and go back to Slack.`,
  );
}

async function installedOrg(
  signIn: SlackOnboarding,
  state: Extract<LinkState, { kind: "install" }>,
  { query, install }: { query: Query; install: SlackInstall },
) {
  if (query.setup_action === "request") {
    return page(
      200,
      `Your request to install Kado on ${state.org} went to its owners. Once one approves it, name ${state.org} to me again in Slack.`,
    );
  }

  if (!query.installation_id) {
    return page(400, "GitHub didn't say where Kado was installed.");
  }

  const org = await signIn.installed(
    state,
    query.installation_id,
    install.botToken,
  );

  return page(
    200,
    `Kado is installed on ${org}. You can close this tab and go back to Slack.`,
  );
}

function exchange(ctx: SlackContext, code: string) {
  return ctx.api.call<{
    access_token: string;
    bot_user_id: string;
    app_id: string;
    team: { id: string; name?: string };
    authed_user?: { id: string };
  }>("oauth.v2.access", undefined, {
    client_id: ctx.settings.clientId,
    client_secret: ctx.settings.clientSecret,
    code,
  });
}

function workspaceName(name?: string) {
  return name ?? "this workspace";
}
