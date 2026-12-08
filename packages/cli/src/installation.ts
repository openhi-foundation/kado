import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { kadoHome } from "@kado/worker";

/**
 * What an operator's CLI knows about the installation it manages. The
 * operator token is read from Secrets Manager with the operator's own AWS
 * credentials; only a local installation keeps it in this file.
 */
export interface Installation {
  readonly name: string;
  readonly url?: string;
  readonly region?: string;
  readonly profile?: string;
  readonly adminSecretArn?: string;
  readonly gitHubSecretArn?: string;
  /** The optional account user token, for cross-organization board cards. */
  readonly gitHubAccountSecretArn?: string;
  /** The Slack app's signing secret and OAuth client. */
  readonly slackSecretArn?: string;
  /** Bot tokens by workspace, written when a workspace installs the app. */
  readonly slackInstallsSecretArn?: string;
  /** API keys for model providers other than Bedrock. */
  readonly modelKeysSecretArn?: string;
  /** Read-only Figma tokens by organization. */
  readonly figmaSecretArn?: string;
  /** ContextNest nest keys by Kado org and connection label. */
  readonly contextNestSecretArn?: string;
  /** Present when the installation runs worker pools. */
  readonly agentCredentialsSecretArn?: string;
  /** CDK context for every deploy, such as kado:cloudWorker=fargate. */
  readonly context?: Record<string, string>;
  readonly adminToken?: string;
}

export const installationPath = (home = kadoHome()) =>
  join(home, "installation.json");

export const readInstallation = async (
  home = kadoHome(),
): Promise<Installation | undefined> => {
  try {
    return JSON.parse(
      await readFile(installationPath(home), "utf8"),
    ) as Installation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

export const writeInstallation = async (
  installation: Installation,
  home = kadoHome(),
): Promise<string> => {
  const path = installationPath(home);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(installation, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(path, 0o600);
  return path;
};

export const requireInstallation = async (): Promise<
  Installation & { url: string }
> => {
  const installation = await readInstallation();
  if (!installation?.url) {
    throw new Error(
      "no installation configured; run kado deploy or kado local up first",
    );
  }
  return installation as Installation & { url: string };
};

export const resolveAdminToken = async (
  installation: Installation,
): Promise<string> => {
  if (process.env.KADO_ADMIN_TOKEN) return process.env.KADO_ADMIN_TOKEN;
  if (installation.adminToken) return installation.adminToken;
  if (installation.adminSecretArn) {
    const client = new SecretsManagerClient({
      region: installation.region,
      profile: installation.profile,
    });
    const { SecretString } = await client.send(
      new GetSecretValueCommand({ SecretId: installation.adminSecretArn }),
    );
    if (SecretString) return SecretString;
  }
  throw new Error(
    "no operator token: set KADO_ADMIN_TOKEN or deploy so the CLI can read it from Secrets Manager",
  );
};

export class AdminClient {
  public static async connect(): Promise<AdminClient> {
    const installation = await requireInstallation();
    return new AdminClient(
      installation.url,
      await resolveAdminToken(installation),
    );
  }

  private constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  public async call<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(new URL(path, this.url), {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(String(json.message ?? response.statusText));
    }
    return json as T;
  }
}
