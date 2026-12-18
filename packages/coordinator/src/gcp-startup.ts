import { GcsArtifactStore, iamSigner } from "./gcs-artifacts";
import { rejectPlaceholderSecrets } from "./placeholder-secrets";

/**
 * Startup for a coordinator on GCP: refuse placeholder secrets first, then
 * build the artifact store that hands workers per-object signed URLs.
 */
export const startGcp = async (
  env: Record<string, string | undefined> = process.env,
): Promise<{ artifacts: GcsArtifactStore }> => {
  rejectPlaceholderSecrets(env);
  const bucket = env.KADO_ARTIFACT_BUCKET;
  if (!bucket) throw new Error("KADO_ARTIFACT_BUCKET is required");
  return { artifacts: new GcsArtifactStore(bucket, await iamSigner()) };
};
