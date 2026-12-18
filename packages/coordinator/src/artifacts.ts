import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/**
 * Where uploaded bundles and larger artifacts go. Writes are keyed by
 * assignment and attempt, so a retried upload overwrites the same object.
 */
export interface ArtifactStore {
  /** Store and return a reference to pass to `get`. */
  put(key: string, body: Buffer): Promise<string>;
  get(ref: string): Promise<Buffer>;
  /**
   * The reference prefix of every upload `uploadSlot` issues for an
   * assignment, ending in a slash: an upload's ref is this and a file name.
   */
  uploadPrefix(assignmentId: string): string;
  /**
   * A short-lived link to put an object at `key` or get it, for bodies too
   * big to pass through the API. Stores without one send everything inline.
   */
  presign?(
    key: string,
    method: "PUT" | "GET",
    seconds: number,
  ): Promise<{ ref: string; url: string }>;
}

export class S3ArtifactStore implements ArtifactStore {
  public constructor(
    private readonly bucket: string,
    private readonly client = new S3Client({}),
  ) {}

  public async put(key: string, body: Buffer): Promise<string> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }),
    );
    return `s3://${this.bucket}/${key}`;
  }

  public uploadPrefix(assignmentId: string): string {
    return `s3://${this.bucket}/uploads/${assignmentId}/`;
  }

  public async presign(
    key: string,
    method: "PUT" | "GET",
    seconds: number,
  ): Promise<{ ref: string; url: string }> {
    const command =
      method === "PUT"
        ? new PutObjectCommand({ Bucket: this.bucket, Key: key })
        : new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return {
      ref: `s3://${this.bucket}/${key}`,
      url: await getSignedUrl(this.client, command, { expiresIn: seconds }),
    };
  }

  public async get(ref: string): Promise<Buffer> {
    const prefix = `s3://${this.bucket}/`;
    if (!ref.startsWith(prefix)) throw new Error(`not in this bucket: ${ref}`);
    const { Body } = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: ref.slice(prefix.length),
      }),
    );
    return Buffer.from(await Body!.transformToByteArray());
  }
}

export class FileArtifactStore implements ArtifactStore {
  public constructor(private readonly root: string) {}

  public async put(key: string, body: Buffer): Promise<string> {
    const target = join(this.root, key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
    return target;
  }

  public uploadPrefix(assignmentId: string): string {
    return `${join(this.root, "uploads", assignmentId)}/`;
  }

  public async get(ref: string): Promise<Buffer> {
    if (!ref.startsWith(this.root)) {
      throw new Error(`not in this store: ${ref}`);
    }
    return readFile(ref);
  }
}
