import type { CliAccessOptions } from "../../access";
import type { GitHubAppSettings } from "../../github";
import { CliAccess, orgInstalledCheck, orgRoleCheck } from "../../access";
import { GitHubApp, GitHubUserSignIn } from "../../github";
import { sha256 } from "../../ids";
import { createDocumentClient } from "../../client";
import { SlackApi } from "../../slack";
import { required } from "./environment";
import { slackInstalls } from "./settings";
import type { RuntimeStore } from "./store";

/**
 * People signing in from the CLI and putting computers in pools: needs the
 * App, for who they are and their roles in each organization. A join
 * request is posted to the organization's check-in channel when it has one.
 */
export const createAccess = async (
  store: RuntimeStore,
): Promise<CliAccess | undefined> => {
  const settings = await store.getGitHubSettings();

  if (!settings) {
    return undefined;
  }

  const app = new GitHubApp(settings);
  const signIn = signInFor(app, settings);
  const api = new SlackApi();

  const options: CliAccessOptions = {
    client: createDocumentClient(),
    tableName: required("KADO_TABLE_NAME"),
    coordinator: store.getCoordinator(),
    stateKey: sha256(
      `kado-cli-sign-in:${settings.clientSecret ?? settings.webhookSecret}`,
    ),
    role: orgRoleCheck(app),
    installed: orgInstalledCheck(app),
    notify: notifyCheckin(store, api),
  };

  return new CliAccess(signIn ? { ...options, signIn } : options);
};

const notifyCheckin =
  (
    store: RuntimeStore,
    api: SlackApi,
  ): NonNullable<CliAccessOptions["notify"]> =>
  async (owner, text) => {
    const board = (await store.getCoordinator().listBoards()).find(
      (b) =>
        b.board.split("/")[0].toLowerCase() === owner.toLowerCase() &&
        b.settings.checkin?.enabled,
    );

    const checkin = board?.settings.checkin;

    if (!checkin) {
      return;
    }

    const install = await slackInstalls().get(checkin.team);

    if (!install) {
      return;
    }

    await api.call("chat.postMessage", install.botToken, {
      channel: checkin.channel,
      text,
    });
  };

export const signInFor = (app: GitHubApp, settings: GitHubAppSettings) => {
  return settings.clientId && settings.clientSecret
    ? new GitHubUserSignIn(
        app,
        { clientId: settings.clientId, clientSecret: settings.clientSecret },
        settings.apiUrl,
      )
    : undefined;
};
