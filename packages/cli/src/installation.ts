import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { kadoHome } from "@kado/worker";
import type { JsonValue } from "@kado/protocol";
import { z } from "zod";
import { writePrivate } from "./profiles";

/**
 * What an operator's CLI knows about the installation it manages. The
 * operator token is read from Secrets Manager with the operator's own AWS
 * credentials; only a local installation keeps it in this file.
 */
export const Installation = z.object({
  name: z.string(),
  url: z.string().optional(),
  region: z.string().optional(),
  profile: z.string().optional(),
  adminSecretArn: z.string().optional(),
  gitHubSecretArn: z.string().optional(),
  /** The optional account user token, for cross-organization board cards. */
  gitHubAccountSecretArn: z.string().optional(),
  /** The Slack app's signing secret and OAuth client. */
  slackSecretArn: z.string().optional(),
  /** Bot tokens by workspace, written when a workspace installs the app. */
  slackInstallsSecretArn: z.string().optional(),
  /** API keys for model providers other than Bedrock. */
  modelKeysSecretArn: z.string().optional(),
  /** Read-only Figma tokens by organization. */
  figmaSecretArn: z.string().optional(),
  /** ContextNest nest keys by Kado org and connection label. */
  contextNestSecretArn: z.string().optional(),
  /** Present when the installation runs worker pools. */
  agentCredentialsSecretArn: z.string().optional(),
  /** CDK context for every deploy, such as kado:cloudWorker=fargate. */
  context: z.record(z.string(), z.string()).optional(),
  adminToken: z.string().optional(),
});
export type Installation = z.infer<typeof Installation>;

export const installationPath = (home = kadoHome()) =>
  join(home, "installation.json");

export const readInstallation = async (
  home = kadoHome(),
): Promise<Installation | undefined> => {
  try {
    return Installation.parse(
      JSON.parse(await readFile(installationPath(home), "utf8")),
    );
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
  await writePrivate(path, installation);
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

  /** A client for a specific installation, such as the one just deployed. */
  public static async forInstallation(
    installation: Installation & { url: string },
  ): Promise<AdminClient> {
    return new AdminClient(
      installation.url,
      await resolveAdminToken(installation),
    );
  }

  private constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  public async call<T = Record<string, JsonValue>>(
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
    const json = (await response.json()) as Record<string, JsonValue>;
    if (!response.ok) {
      throw new Error(
        z.string().catch(response.statusText).parse(json.message),
      );
    }
    return json as T;
  }
}
