import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { GitHubAppSettings } from "../../github";
import type { Coordinator } from "../../coordinator";
import { SlackAppSettings, SlackInstalls } from "../../slack";
import type { SlackInstall, SlackInstallStore } from "../../slack";
import { required } from "./environment";

const appSettings = <T>(
  read: (secret: string) => T | undefined | Promise<T | undefined>,
) => {
  let cached: Promise<T | undefined> | undefined;
  let fetchedAt = 0;

  return (arn: string | undefined) => {
    if (!arn) {
      return Promise.resolve(undefined);
    }

    if (Date.now() - fetchedAt > APP_SETTINGS_TTL_MS) {
      cached = undefined;
    }

    if (!cached) {
      fetchedAt = Date.now();
    }

    cached ??= new SecretsManagerClient({})
      .send(new GetSecretValueCommand({ SecretId: arn }))
      .then((result) => read(result.SecretString ?? "{}"))
      .then((settings) => {
        if (!settings) {
          cached = undefined;
        }

        return settings;
      })
      .catch((error: unknown) => {
        cached = undefined;
        throw error;
      });

    return cached;
  };
};

/** Re-read so a reconnect (new webhook secret) reaches warm containers. */
const APP_SETTINGS_TTL_MS = 5 * 60_000;

/**
 * The GitHub App settings an operator stored with `kado connect github`.
 * Until then the secret holds a placeholder and GitHub is not connected.
 */
export const githubSettings = (getCoordinator: () => Coordinator) => {
  const load = appSettings<GitHubAppSettings>(async (secret) => {
    const parsed = GitHubAppSettings.safeParse(JSON.parse(secret));

    if (!parsed.success) {
      return undefined;
    }

    const settings = parsed.data;

    if (
      ![settings.appId, settings.privateKey, settings.webhookSecret].every(
        Boolean,
      )
    ) {
      return undefined;
    }

    const linked = (await getCoordinator().listOrgLinks()).map((l) => l.org);

    return {
      ...settings,
      allowedOwners: [...(settings.allowedOwners ?? []), ...linked],
    };
  });

  return () => load(process.env.KADO_GITHUB_SECRET_ARN);
};

/**
 * The Slack app's credentials an operator stored with `kado slack connect`.
 * Until then the secret holds a placeholder and Slack is not connected.
 */
const loadSlack = appSettings<SlackAppSettings>((secret) => {
  const parsed = SlackAppSettings.safeParse(JSON.parse(secret));

  if (!parsed.success) {
    return undefined;
  }

  const settings = parsed.data;

  return settings.signingSecret && settings.clientId && settings.clientSecret
    ? settings
    : undefined;
});

export const getSlackSettings = () =>
  loadSlack(process.env.KADO_SLACK_SECRET_ARN);

/**
 * Bot tokens by workspace, in one secret the OAuth callback writes. Installs
 * are rare, so a read before every write is enough.
 */
export const slackInstalls = (): SlackInstallStore => {
  const arn = required("KADO_SLACK_INSTALLS_SECRET_ARN");
  const secrets = new SecretsManagerClient({});

  const read = async (): Promise<Record<string, SlackInstall>> => {
    const result = await secrets.send(
      new GetSecretValueCommand({ SecretId: arn }),
    );

    return SlackInstalls.parse(JSON.parse(result.SecretString ?? "{}"));
  };

  return {
    get: async (team) => (await read())[team],
    put: async (install) => {
      const all = await read();
      await secrets.send(
        new PutSecretValueCommand({
          SecretId: arn,
          SecretString: JSON.stringify({ ...all, [install.team]: install }),
        }),
      );
    },
  };
};
