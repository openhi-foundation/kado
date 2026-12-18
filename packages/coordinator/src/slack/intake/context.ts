import type { SlackAppSettings, SlackInstallStore } from "../api";
import type { Coordinator } from "../../coordinator";
import type { SlackReplies } from "../replies";
import type { GitHubApp } from "../../github/app";
import { SlackApi } from "../api";
import type { SlackPeople, SlackAssistant } from "../integration";
import type { SlackAdmin } from "../admin";
import type { SlackLogins } from "../logins";
import type { HeldActions } from "../../guard/held";
import { writeEvent } from "../../substrate/utils/log";
import type { EventLogger } from "../../substrate/utils/log";

export const SLACK_SOURCE = "slack";

export type SlackOptions = [
  settings: SlackAppSettings,
  installs: SlackInstallStore,
  coordinator: Coordinator,
  replies: SlackReplies,
  github?: GitHubApp,
  api?: SlackApi,
  log?: EventLogger,
  now?: () => Date,
  people?: SlackPeople,
  admin?: SlackAdmin,
  helper?: SlackAssistant,
];

const currentTime = () => new Date();

export function slackContext([
  settings,
  installs,
  coordinator,
  replies,
  github,
  api = new SlackApi(),
  log = writeEvent,
  now = currentTime,
  people,
  admin,
  helper,
]: SlackOptions) {
  const channelHomes = new Map<string, string>();

  return {
    settings,
    installs,
    coordinator,
    replies,
    github,
    api,
    log,
    now,
    people,
    admin,
    helper,
    channelHomes,
  };
}

export type SlackContext = ReturnType<typeof slackContext> & {
  logins?: SlackLogins;
  held?: Pick<HeldActions, "decide">;
  workspaceList?: {
    at: number;
    list: Awaited<ReturnType<Coordinator["listSlackWorkspaces"]>>;
  };
};

export function ignore(
  ctx: SlackContext,
  reason: string,
  detail: { team: string; user?: string },
) {
  ctx.log({ msg: "kado.slack_ignored", reason, ...detail });
}
