import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { decoyKeyFromEnv, setDecoyKey } from "@kado/protocol";
import { S3ArtifactStore } from "../../artifacts";
import { BedrockImageModel } from "../../images";
import { createDocumentClient } from "../../client";
import { EngineCards } from "../../engine-cards";
import { S3ScreenshotHost } from "../../screenshots";

export const required = (name: string): string => {
  const value = process.env[name];

  if (!value) {
    throw new Error(`${name} is not set`);
  }

  return value;
};

/** Where QA screenshots are published, once the bucket is deployed. */
export const getScreenshotHost = () => {
  const bucket = process.env.KADO_SCREENSHOTS_BUCKET;
  const domain = process.env.KADO_SCREENSHOTS_DOMAIN;

  return bucket && domain ? new S3ScreenshotHost(bucket, domain) : undefined;
};

/** The image model runs may use, once the installation names one. */
export const getImages = () => {
  const model = process.env.KADO_IMAGE_MODEL;

  return model
    ? {
        model: new BedrockImageModel(model),
        artifacts: getArtifacts(),
        host: getScreenshotHost(),
      }
    : undefined;
};

let artifacts: S3ArtifactStore | undefined;

export const getArtifacts = () => {
  artifacts ??= new S3ArtifactStore(required("KADO_ARTIFACT_BUCKET"));

  return artifacts;
};

/** Cards an outside workflow engine hands to Kado. */
export const getEngineCards = () =>
  new EngineCards(createDocumentClient(), required("KADO_TABLE_NAME"));

let decoyKeyLoaded: Promise<void> | undefined;

/**
 * Sets the installation's decoy key from its secret, once per container, so
 * the coordinator recognizes the decoys the workers plant. Await it before
 * anything scans. Without the secret's name (a local run) the environment's
 * KADO_DECOY_KEY applies. If the secret can't be read, this rejects and
 * so does every scan after it (no fallback to a random key). Workers that
 * aren't AWS ECS pools get no KADO_DECOY_KEY, so the decoys they plant are
 * not recognized by the coordinator's scan. The key is never logged.
 */
export const loadDecoyKey = (): Promise<void> => {
  const arn = process.env.KADO_DECOY_KEY_SECRET_ARN;

  if (!arn) {
    const fromEnv = decoyKeyFromEnv(process.env);

    if (fromEnv) {
      setDecoyKey(fromEnv);
    }

    return Promise.resolve();
  }

  decoyKeyLoaded ??= new SecretsManagerClient({})
    .send(new GetSecretValueCommand({ SecretId: arn }))
    .then((result) => {
      if (!result.SecretString) {
        throw new Error("the decoy key secret has no value");
      }

      setDecoyKey(result.SecretString);

      return undefined;
    })
    .catch((error: unknown) => {
      decoyKeyLoaded = undefined;
      throw error;
    });

  return decoyKeyLoaded;
};

let adminToken: Promise<string> | undefined;

export const getAdminToken = (): Promise<string> => {
  adminToken ??= new SecretsManagerClient({})
    .send(
      new GetSecretValueCommand({
        SecretId: required("KADO_ADMIN_SECRET_ARN"),
      }),
    )
    .then((result) => result.SecretString ?? "")
    .catch((error: unknown) => {
      adminToken = undefined;
      throw error;
    });

  return adminToken;
};
