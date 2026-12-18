import { randomBytes } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOTS,
  type Screenshot,
} from "@kado/protocol";
import type { ArtifactStore } from "./artifacts";

/**
 * Where QA screenshots are posted from: a bucket behind CloudFront, each
 * under a path nobody can guess, gone after 90 days. GitHub comments show
 * them inline from there.
 */
export interface ScreenshotHost {
  /** Store an image at `key` and return its public URL. */
  publish(key: string, body: Buffer, contentType: string): Promise<string>;
}

export class S3ScreenshotHost implements ScreenshotHost {
  public constructor(
    private readonly bucket: string,
    /** The CloudFront distribution's domain, such as d123.cloudfront.net. */
    private readonly domain: string,
    private readonly client = new S3Client({}),
  ) {}

  public async publish(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: "public, max-age=86400, immutable",
      }),
    );
    return `https://${this.domain}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }
}

/**
 * An image's type from its first bytes: PNG, JPEG or WebP, the only kinds
 * Kado posts. Whatever the file was called, anything else is refused.
 */
export const imageType = (bytes: Buffer): string | undefined => {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return bytes[2] === 0xff ? "image/jpeg" : undefined;
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
};

/** A screenshot as posted: where people see it, and its bytes for Slack. */
export interface PostedScreenshot {
  readonly name: string;
  readonly caption?: string;
  readonly url?: string;
  readonly contentType: string;
  readonly body: Buffer;
}

/**
 * Whether `ref` is an object directly under `prefix`, the store's own upload
 * prefix for this assignment: the whole prefix, then one file name, with no
 * `..`, empty or nested segments.
 */
export const isOwnUpload = (ref: string, prefix: string): boolean => {
  if (!ref.startsWith(prefix)) return false;
  const file = ref.slice(prefix.length);
  return file !== "" && file !== ".." && file !== "." && !file.includes("/");
};

/**
 * A run's screenshots, read from the artifact store and checked (only this
 * assignment's uploads, an allowed image type, five megabytes at most,
 * twelve at most), then published under `qa/<32 random hex>/<n>-<name>`
 * when there's a host. One that fails a check is left out.
 */
export const publishScreenshots = async (args: {
  readonly artifacts: ArtifactStore;
  readonly host?: ScreenshotHost;
  readonly assignmentId: string;
  readonly screenshots: ReadonlyArray<Screenshot>;
  readonly random?: () => string;
  readonly log?: (entry: Record<string, unknown>) => void;
}): Promise<Array<PostedScreenshot>> => {
  const folder = (args.random ?? (() => randomBytes(16).toString("hex")))();
  const posted: Array<PostedScreenshot> = [];
  for (const shot of args.screenshots.slice(0, MAX_SCREENSHOTS)) {
    if (
      !isOwnUpload(shot.ref, args.artifacts.uploadPrefix(args.assignmentId))
    ) {
      args.log?.({ msg: "kado.screenshot_refused", reason: "not this run's" });
      continue;
    }
    try {
      const body = await args.artifacts.get(shot.ref);
      const contentType = imageType(body);
      if (!contentType || body.length > MAX_SCREENSHOT_BYTES) {
        args.log?.({
          msg: "kado.screenshot_refused",
          reason: contentType ? "too big" : "not an image",
        });
        continue;
      }
      const name = shot.name.replace(/[^\w.-]/g, "_");
      const url = args.host
        ? await args.host.publish(
            `qa/${folder}/${posted.length + 1}-${name}`,
            body,
            contentType,
          )
        : undefined;
      posted.push({
        name: shot.name,
        ...(shot.caption ? { caption: shot.caption } : {}),
        ...(url ? { url } : {}),
        contentType,
        body,
      });
    } catch (error) {
      args.log?.({
        msg: "kado.screenshot_unavailable",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return posted;
};
