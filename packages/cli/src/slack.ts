import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  SlackAppSettings,
  SlackInstalls,
  type SlackInstall,
} from "@kado/coordinator";
import type { Installation } from "./installation";

const client = (installation: Installation) =>
  new SecretsManagerClient({
    region: installation.region,
    profile: installation.profile,
  });

const arnOf = (
  installation: Installation,
  field: "slackSecretArn" | "slackInstallsSecretArn",
) => {
  const arn = installation[field];
  if (!arn) {
    throw new Error(
      "this installation has no Slack secrets; deploy (or attach) again first",
    );
  }
  return arn;
};

/** Store the Slack app's credentials, or `{}` to disconnect Slack. */
export const storeSlackSettings = async (
  installation: Installation,
  settings: SlackAppSettings | Record<string, never>,
): Promise<string> => {
  const arn = arnOf(installation, "slackSecretArn");
  await client(installation).send(
    new PutSecretValueCommand({
      SecretId: arn,
      SecretString: JSON.stringify(settings),
    }),
  );
  return arn;
};

export const loadSlackSettings = async (
  installation: Installation,
): Promise<SlackAppSettings | undefined> => {
  if (!installation.slackSecretArn) return undefined;
  const { SecretString } = await client(installation).send(
    new GetSecretValueCommand({ SecretId: installation.slackSecretArn }),
  );
  const parsed = SlackAppSettings.safeParse(JSON.parse(SecretString ?? "{}"));
  return parsed.success &&
    parsed.data.signingSecret &&
    parsed.data.clientId &&
    parsed.data.clientSecret
    ? parsed.data
    : undefined;
};

/** Installed workspaces, without their tokens. */
export const loadSlackInstalls = async (
  installation: Installation,
): Promise<Array<Omit<SlackInstall, "botToken">>> => {
  if (!installation.slackInstallsSecretArn) return [];
  const { SecretString } = await client(installation).send(
    new GetSecretValueCommand({
      SecretId: installation.slackInstallsSecretArn,
    }),
  );
  const all = SlackInstalls.parse(JSON.parse(SecretString ?? "{}"));
  return Object.values(all).map(({ botToken: _token, ...rest }) => rest);
};
