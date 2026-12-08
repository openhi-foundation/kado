import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { AccountSecret, GitHubAppSettings } from "@kado/coordinator";
import { kadoHome } from "@kado/worker";
import type { Installation } from "./installation";

export const localGitHubPath = (home = kadoHome()) => join(home, "github.json");

export const readLocalGitHub = async (
  home = kadoHome(),
): Promise<GitHubAppSettings | undefined> => {
  try {
    return JSON.parse(
      await readFile(localGitHubPath(home), "utf8"),
    ) as GitHubAppSettings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/**
 * Store the GitHub App settings where the installation reads them: Secrets
 * Manager for a deployed installation, an owner-only file for a local one.
 */
export const storeGitHubSettings = async (
  installation: Installation,
  settings: GitHubAppSettings,
): Promise<string> => {
  if (installation.gitHubSecretArn) {
    const client = new SecretsManagerClient({
      region: installation.region,
      profile: installation.profile,
    });
    await client.send(
      new PutSecretValueCommand({
        SecretId: installation.gitHubSecretArn,
        SecretString: JSON.stringify(settings),
      }),
    );
    return installation.gitHubSecretArn;
  }
  const path = localGitHubPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(path, 0o600);
  return path;
};

/**
 * The stored GitHub App settings, from wherever this installation keeps them.
 */
export const loadGitHubSettings = async (
  installation: Installation,
): Promise<GitHubAppSettings | undefined> => {
  if (!installation.gitHubSecretArn) return readLocalGitHub();
  const client = new SecretsManagerClient({
    region: installation.region,
    profile: installation.profile,
  });
  const { SecretString } = await client.send(
    new GetSecretValueCommand({ SecretId: installation.gitHubSecretArn }),
  );
  const parsed = JSON.parse(SecretString ?? "{}") as Partial<GitHubAppSettings>;
  return parsed.appId && parsed.privateKey
    ? (parsed as GitHubAppSettings)
    : undefined;
};

/** The account's user token secret, when the deploy has one. */
const accountSecretArn = (installation: Installation): string => {
  if (!installation.gitHubAccountSecretArn) {
    throw new Error(
      "this installation has no account secret; deploy (or attach) again first",
    );
  }
  return installation.gitHubAccountSecretArn;
};

export const loadAccountSecret = async (
  installation: Installation,
): Promise<AccountSecret | undefined> => {
  if (!installation.gitHubAccountSecretArn) return undefined;
  const { SecretString } = await new SecretsManagerClient({
    region: installation.region,
    profile: installation.profile,
  }).send(
    new GetSecretValueCommand({
      SecretId: installation.gitHubAccountSecretArn,
    }),
  );
  const parsed = JSON.parse(SecretString ?? "{}") as Partial<AccountSecret>;
  return parsed.refreshToken ? (parsed as AccountSecret) : undefined;
};

/** Store the account's token, or `{}` to disconnect it. */
export const storeAccountSecret = async (
  installation: Installation,
  secret: AccountSecret | Record<string, never>,
): Promise<string> => {
  const arn = accountSecretArn(installation);
  await new SecretsManagerClient({
    region: installation.region,
    profile: installation.profile,
  }).send(
    new PutSecretValueCommand({
      SecretId: arn,
      SecretString: JSON.stringify(secret),
    }),
  );
  return arn;
};
