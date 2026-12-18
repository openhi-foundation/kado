import { createHash } from "node:crypto";
import type { ArtifactStore } from "./artifacts";

const HOST = "storage.googleapis.com";
const ALGORITHM = "GOOG4-RSA-SHA256";

/** Every signed object lives at `uploads|downloads/<assignmentId>/<file>`. */
const SCOPED_KEY = /^(uploads|downloads)\/[A-Za-z0-9_-]+\/[^/]+$/;

/** GCS V4 signed URLs last at most seven days. */
const MAX_SECONDS = 604800;

/** Sign bytes as the coordinator's service account; returns hex. */
export type GcsSigner = {
  readonly email: string;
  sign(data: string): Promise<string>;
};

const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const stamp = (now: Date) => now.toISOString().replace(/[-:]|\.\d{3}/g, "");

/**
 * GCS V4 signed URL for one object. Workers hold no bucket role: each upload
 * or download goes through a link the coordinator signs for that object alone.
 */
export const signGcsUrl = async (input: {
  readonly bucket: string;
  readonly key: string;
  readonly method: "PUT" | "GET";
  readonly seconds: number;
  readonly signer: GcsSigner;
  readonly now?: Date;
}): Promise<string> => {
  const datetime = stamp(input.now ?? new Date());
  const date = datetime.slice(0, 8);
  const scope = `${date}/auto/storage/goog4_request`;
  const path = `/${input.bucket}/${input.key.split("/").map(encode).join("/")}`;
  const query = Object.entries({
    "X-Goog-Algorithm": ALGORITHM,
    "X-Goog-Credential": `${input.signer.email}/${scope}`,
    "X-Goog-Date": datetime,
    "X-Goog-Expires": String(input.seconds),
    "X-Goog-SignedHeaders": "host",
  })
    .map(([k, v]) => [encode(k), encode(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    input.method,
    path,
    query,
    `host:${HOST}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const toSign = [
    ALGORITHM,
    datetime,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const signature = await input.signer.sign(toSign);
  return `https://${HOST}${path}?${query}&X-Goog-Signature=${signature}`;
};

/**
 * Artifacts in a GCS bucket the coordinator alone may touch. Workers reach
 * objects only through `presign`'s per-object V4 signed URLs.
 */
export class GcsArtifactStore implements ArtifactStore {
  public constructor(
    private readonly bucket: string,
    private readonly signer: GcsSigner,
    private readonly fetcher: typeof fetch = fetch,
    private readonly token: () => Promise<string> = metadataToken,
  ) {}

  private url(key: string) {
    return `https://${HOST}/storage/v1/b/${this.bucket}/o/${encodeURIComponent(key)}`;
  }

  public async put(key: string, body: Buffer): Promise<string> {
    const response = await this.fetcher(
      `https://${HOST}/upload/storage/v1/b/${this.bucket}/o?uploadType=media&name=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${await this.token()}` },
        body: new Uint8Array(body),
      },
    );
    if (!response.ok) throw new Error(`gcs put failed: ${response.status}`);
    return `gs://${this.bucket}/${key}`;
  }

  public uploadPrefix(assignmentId: string): string {
    return `gs://${this.bucket}/uploads/${assignmentId}/`;
  }

  public async presign(
    key: string,
    method: "PUT" | "GET",
    seconds: number,
  ): Promise<{ ref: string; url: string }> {
    if (!Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_SECONDS) {
      throw new Error(`expiry must be 1..${MAX_SECONDS} seconds: ${seconds}`);
    }
    if (!SCOPED_KEY.test(key) || key.split("/").some((p) => p === "..")) {
      throw new Error(`refusing to sign outside an assignment prefix: ${key}`);
    }
    return {
      ref: `gs://${this.bucket}/${key}`,
      url: await signGcsUrl({
        bucket: this.bucket,
        key,
        method,
        seconds,
        signer: this.signer,
      }),
    };
  }

  public async get(ref: string): Promise<Buffer> {
    const prefix = `gs://${this.bucket}/`;
    if (!ref.startsWith(prefix)) throw new Error(`not in this bucket: ${ref}`);
    const response = await this.fetcher(
      `${this.url(ref.slice(prefix.length))}?alt=media`,
      { headers: { authorization: `Bearer ${await this.token()}` } },
    );
    if (!response.ok) throw new Error(`gcs get failed: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
}

const metadata = async (path: string, fetcher: typeof fetch = fetch) => {
  const response = await fetcher(
    `http://metadata.google.internal/computeMetadata/v1/${path}`,
    { headers: { "metadata-flavor": "Google" } },
  );
  if (!response.ok) throw new Error(`metadata ${path}: ${response.status}`);
  return response;
};

/** The coordinator's access token, from the Cloud Run metadata server. */
export const metadataToken = async (): Promise<string> =>
  (
    (await (
      await metadata("instance/service-accounts/default/token")
    ).json()) as { access_token: string }
  ).access_token;

/**
 * Signs with the coordinator's own service account through IAM Credentials
 * `signBlob`, so no key exists. It needs `roles/iam.serviceAccountTokenCreator`
 * on itself.
 */
export const iamSigner = async (
  fetcher: typeof fetch = fetch,
  token: () => Promise<string> = metadataToken,
): Promise<GcsSigner> => {
  const email = await (
    await metadata("instance/service-accounts/default/email", fetcher)
  ).text();
  return {
    email,
    sign: async (data) => {
      const response = await fetcher(
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${email}:signBlob`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${await token()}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            payload: Buffer.from(data).toString("base64"),
          }),
        },
      );
      if (!response.ok) throw new Error(`signBlob failed: ${response.status}`);
      const { signedBlob } = (await response.json()) as { signedBlob: string };
      return Buffer.from(signedBlob, "base64").toString("hex");
    },
  };
};
