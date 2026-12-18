import type {
  SlackChannelSettings,
  SlackWorkspaceSettings,
} from "@kado/protocol";
import type { OrgLinkRecord } from "../../substrate/types/org";
import type {
  OnboardingRecord,
  SlackChannelRecord,
  SlackUserRecord,
  SlackWorkspaceRecord,
} from "../../substrate/types/slack";
import {
  getSlackWorkspace as fetchSlackWorkspace,
  listSlackWorkspaces as fetchSlackWorkspaces,
  putSlackWorkspace as saveSlackWorkspace,
  removeSlackWorkspace as deleteSlackWorkspace,
} from "../domains/slack/workspaces";
import {
  getOnboarding as fetchOnboarding,
  listOnboardings as fetchOnboardings,
  putOnboarding as saveOnboarding,
} from "../domains/slack/onboarding";
import {
  getSlackChannel as fetchSlackChannel,
  putSlackChannel as saveSlackChannel,
  removeSlackChannel as deleteSlackChannel,
} from "../domains/slack/channels";
import {
  getOrgLink as fetchOrgLink,
  linkOrg as saveLinkOrg,
  listOrgLinks as fetchOrgLinks,
} from "../domains/slack/org-links";
import { moveOwner as relocateOwner } from "../domains/slack/owner-move";
import {
  getSlackUser as fetchSlackUser,
  putSlackUser as saveSlackUser,
} from "../domains/slack/people";
import type { FacadeMethods } from "./groups/receiver";

export const slackMethods = {
  /* ---------------------------------------------------------------------- */
  /* Slack                                                                  */
  /* ---------------------------------------------------------------------- */

  /** Serve a Slack workspace, for these owners only. */
  putSlackWorkspace(
    team: string,
    settings: SlackWorkspaceSettings,
  ): Promise<SlackWorkspaceRecord> {
    return saveSlackWorkspace(this.ctx, team, settings);
  },

  getSlackWorkspace(team: string): Promise<SlackWorkspaceRecord | undefined> {
    return fetchSlackWorkspace(this.ctx, team);
  },

  listSlackWorkspaces(): Promise<
    Array<SlackWorkspaceRecord & { channels: Array<SlackChannelRecord> }>
  > {
    return fetchSlackWorkspaces(this.ctx);
  },

  /** Stop serving a workspace; its channel defaults go with it. */
  removeSlackWorkspace(team: string): Promise<void> {
    return deleteSlackWorkspace(this.ctx, team);
  },

  putSlackChannel(
    team: string,
    channel: string,
    settings: SlackChannelSettings,
  ): Promise<SlackChannelRecord> {
    return saveSlackChannel(this.ctx, {
      team,
      channel,
      settings,
    });
  },

  getSlackChannel(
    team: string,
    channel: string,
  ): Promise<SlackChannelRecord | undefined> {
    return fetchSlackChannel(this.ctx, team, channel);
  },

  removeSlackChannel(team: string, channel: string): Promise<void> {
    return deleteSlackChannel(this.ctx, team, channel);
  },

  /**
   * Link an organization to a workspace. One workspace per organization:
   * linking one that another workspace has is refused. The organization
   * joins the workspace's Kado org, which is made on the first link with
   * the organizations the workspace already serves; one in another Kado
   * org is refused.
   */
  linkOrg(org: string, team: string, linkedBy: string): Promise<OrgLinkRecord> {
    return saveLinkOrg(this.ctx, { org, team, linkedBy });
  },

  /**
   * An account's repositories moved to another, such as a person's to their
   * new organization. Returns how many records moved.
   */
  moveOwner(from: string, to: string, team: string): Promise<number> {
    return relocateOwner(this.ctx, { from, to, team });
  },

  getOrgLink(org: string): Promise<OrgLinkRecord | undefined> {
    return fetchOrgLink(this.ctx, org);
  },

  /** Organizations linked through onboarding, which Kado serves. */
  listOrgLinks(): Promise<Array<OrgLinkRecord>> {
    return fetchOrgLinks(this.ctx);
  },

  putOnboarding(
    record: Omit<OnboardingRecord, "updatedAt">,
  ): Promise<OnboardingRecord> {
    return saveOnboarding(this.ctx, record);
  },

  listOnboardings(): Promise<Array<OnboardingRecord>> {
    return fetchOnboardings(this.ctx);
  },

  getOnboarding(team: string): Promise<OnboardingRecord | undefined> {
    return fetchOnboarding(this.ctx, team);
  },

  putSlackUser(
    user: string,
    login: string,
    team?: string,
  ): Promise<SlackUserRecord> {
    return saveSlackUser(this.ctx, { user, login, team });
  },

  getSlackUser(user: string): Promise<SlackUserRecord | undefined> {
    return fetchSlackUser(this.ctx, user);
  },
} satisfies FacadeMethods;
