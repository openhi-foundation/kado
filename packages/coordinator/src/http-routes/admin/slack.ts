import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { z } from "zod";
import {
  SlackTeamId,
  SlackChannelId,
  SlackWorkspaceSettings,
  SlackChannelSettings,
} from "@kado/protocol";

export function slackRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("PUT", "/v1/admin/slack/admin", async (req) => {
    const body = parseBody(
      z.object({ team: SlackTeamId, channel: SlackChannelId }),
      req.body,
    );

    return c.putSlackAdmin(body.team, body.channel);
  });
  routes.admin("GET", "/v1/admin/slack/workspaces", async () => ({
    workspaces: await c.listSlackWorkspaces(),
  }));
  routes.admin("PUT", "/v1/admin/slack/workspaces/:team", async (req, p) =>
    c.putSlackWorkspace(
      parseBody(SlackTeamId, JSON.stringify(p.team)),
      parseBody(SlackWorkspaceSettings, req.body),
    ),
  );
  routes.admin(
    "DELETE",
    "/v1/admin/slack/workspaces/:team",
    async (_req, p) => {
      await c.removeSlackWorkspace(p.team);

      return { removed: p.team };
    },
  );
}

export function channelRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin(
    "PUT",
    "/v1/admin/slack/workspaces/:team/channels/:channel",
    async (req, p) =>
      c.putSlackChannel(
        p.team,
        parseBody(SlackChannelId, JSON.stringify(p.channel)),
        parseBody(SlackChannelSettings, req.body),
      ),
  );
  routes.admin(
    "DELETE",
    "/v1/admin/slack/workspaces/:team/channels/:channel",
    async (_req, p) => {
      await c.removeSlackChannel(p.team, p.channel);

      return { removed: p.channel };
    },
  );
}
