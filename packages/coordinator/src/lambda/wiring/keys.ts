import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { nestKeysFrom } from "../../contextnest";
import type { NestKeys } from "../../contextnest";
import { serviceError } from "../../pools/cloud/response";
import { StringFields } from "../../secrets";

/**
 * Nest keys, from `kado org connect contextnest`, read at most every five
 * minutes (a fresh read when a connection is just being tested). None when
 * the installation has no ContextNest secret.
 */
let nestKeys: { at: number; keys: Record<string, string> } | undefined;

const connectionKeys = new Map<
  string,
  { at: number; keys: Record<string, string> | undefined }
>();

export const parseConnectionKeys = (secretString: string | undefined) => {
  try {
    return StringFields.parse(JSON.parse(secretString ?? "{}"));
  } catch {
    throw new Error("Invalid ContextNest connection secret");
  }
};

export const getNestKeys = (): NestKeys | undefined => {
  const arn = process.env.KADO_CONTEXTNEST_SECRET_ARN;

  if (!arn) {
    return undefined;
  }

  const client = new SecretsManagerClient({});

  return nestKeysFrom(
    async (fresh) => {
      if (fresh || !nestKeys || Date.now() - nestKeys.at > 5 * 60_000) {
        const result = await client.send(
          new GetSecretValueCommand({ SecretId: arn }),
        );

        nestKeys = {
          at: Date.now(),
          keys: parseConnectionKeys(result.SecretString),
        };
      }

      return nestKeys.keys;
    },
    // Per-org secrets, which may not exist yet: the shared one is the fallback.
    async (name, fresh) => {
      const cached = connectionKeys.get(name);

      if (!fresh && cached && Date.now() - cached.at < 5 * 60_000) {
        return cached.keys;
      }

      const keys = await readConnectionKeys(client, name);
      connectionKeys.set(name, { at: Date.now(), keys });

      return keys;
    },
  );
};

const readConnectionKeys = async (
  client: SecretsManagerClient,
  name: string,
) => {
  try {
    const result = await client.send(
      new GetSecretValueCommand({ SecretId: name }),
    );

    return parseConnectionKeys(result.SecretString);
  } catch (error) {
    if (
      serviceError.safeParse(error).data?.name !== "ResourceNotFoundException"
    ) {
      throw error;
    }
  }

  return undefined;
};
