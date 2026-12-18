import {
  DOCUMENT_FORMATS,
  IMAGE_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS,
} from "@kado/protocol";
import type { ArtifactStore } from "./artifacts";
import type { StoredAttachment } from "./coordinator";
import { StreamChunk } from "./stream-chunk";

/** Images an agent can look at; anything else is left out. */
export const IMAGE_TYPES: ReadonlySet<string> = new Set(IMAGE_MIME_TYPES);

export { DOCUMENT_FORMATS };

/** Document types by file extension, for sources that give no type. */
const DOCUMENT_BY_EXTENSION: ReadonlyMap<string, string> = new Map(
  Object.entries(DOCUMENT_FORMATS).map(([type, ext]) => [ext, type]),
);

export const isDocumentType = (type: string) =>
  Object.hasOwn(DOCUMENT_FORMATS, type);

/** What Kado can read, and the most bytes of each kind. */
const limitOf = (type: string) =>
  isDocumentType(type) ? MAX_DOCUMENT_BYTES : MAX_ATTACHMENT_BYTES;

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** An image or document found where work was asked for, not downloaded yet. */
export interface FoundImage {
  readonly name: string;
  /** Where it was posted, as the agent is told. */
  readonly from: string;
  /** What the source says it is; the response's type otherwise. */
  readonly mimeType?: string;
  /** Why it can't be read, for a file seen but left out; it is never fetched. */
  readonly unreadable?: string;
  readonly fetch: () => Promise<Response>;
}

/** A Slack file as events and conversations.replies list it. */
export interface SlackFile {
  readonly id?: string;
  readonly name?: string;
  readonly mimetype?: string;
  readonly size?: number;
  readonly url_private?: string;
  readonly url_private_download?: string;
}

/**
 * Images and documents shared in Slack messages. Their links need the
 * workspace's bot token, with the files:read scope. A file Kado can't read
 * (too big, or a type it doesn't take) is kept with the reason, so it can
 * say it saw it.
 */
export const slackImages = (
  files: ReadonlyArray<SlackFile>,
  token: string,
  from: string,
): Array<FoundImage> =>
  files.flatMap((f) => {
    const url = f.url_private_download ?? f.url_private;
    const type = f.mimetype?.split(";")[0].trim() ?? "";
    const name = f.name ?? `${f.id ?? "file"}.${type.split("/")[1] ?? "bin"}`;
    const base = {
      name,
      from,
      mimeType: f.mimetype,
      fetch: () =>
        fetch(url!, { headers: { authorization: `Bearer ${token}` } }),
    };
    if (!url) return [];
    if (!IMAGE_TYPES.has(type) && !isDocumentType(type)) {
      return [
        {
          ...base,
          unreadable: `${type ? `its type, ${type},` : "its type"} isn't one I can read (images, PDF, txt, csv, md, html, doc, docx, xls and xlsx are)`,
        },
      ];
    }
    if ((f.size ?? 0) > limitOf(type)) {
      return [
        {
          ...base,
          unreadable: `it's ${megabytes(f.size!)}, over the ${megabytes(limitOf(type))} limit`,
        },
      ];
    }
    return [base];
  });

/** Hosts GitHub serves pasted images from, signed for private repos. */
const GITHUB_IMAGE =
  /^https:\/\/(?:[\w-]+\.githubusercontent\.com|github\.com\/user-attachments)\//;

/**
 * Images in a GitHub issue or comment, from its rendered HTML: there,
 * private repositories' images are short-lived signed links that need no
 * token. Images hosted anywhere else are left out.
 */
export const githubImages = (
  html: string | undefined,
  from: string,
): Array<FoundImage> => {
  const found: Array<FoundImage> = [];
  for (const match of (html ?? "").matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)) {
    const url = match[1].replace(/&amp;/g, "&");
    if (!GITHUB_IMAGE.test(url)) continue;
    if (found.some((f) => f.name === nameOf(url, found.length))) continue;
    found.push({
      name: nameOf(url, found.length),
      from,
      fetch: () => fetch(url),
    });
  }
  return found;
};

/**
 * Documents linked in a GitHub issue or comment (an uploaded PDF is a link,
 * not an image), from its rendered HTML. Only GitHub's own hosts.
 */
export const githubDocuments = (
  html: string | undefined,
  from: string,
): Array<FoundImage> => {
  const found: Array<FoundImage> = [];
  for (const match of (html ?? "").matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
    const url = match[1].replace(/&amp;/g, "&");
    if (!GITHUB_IMAGE.test(url)) continue;
    let name: string;
    try {
      name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    } catch {
      continue;
    }
    const mimeType = DOCUMENT_BY_EXTENSION.get(
      name.split(".").pop()?.toLowerCase() ?? "",
    );
    if (!mimeType || found.some((f) => f.name === name)) continue;
    found.push({ name, from, mimeType, fetch: () => fetch(url) });
  }
  return found;
};

const nameOf = (url: string, n: number) => {
  const last = new URL(url).pathname.split("/").pop() ?? "";
  return /\.\w{3,4}$/.test(last) ? last : `image-${n + 1}`;
};

/** A file seen but not kept, and why. */
export interface SkippedFile {
  readonly name: string;
  readonly why: string;
}

/**
 * Download the images and keep them as artifacts, newest first, as many as
 * a task takes. One that won't download, isn't an image or is too big is
 * skipped, so the work still starts.
 */
export const saveImages = async (
  artifacts: ArtifactStore,
  prefix: string,
  found: ReadonlyArray<FoundImage>,
  log: (entry: Record<string, unknown>) => void = () => {},
  /** Filled with a sentence for each file seen but not kept. */
  skipped: Array<SkippedFile> = [],
): Promise<Array<StoredAttachment>> => {
  const saved: Array<StoredAttachment> = [];
  const skip = (name: string, why: string) => skipped.push({ name, why });
  const documents = () =>
    saved.filter((a) => isDocumentType(a.mimeType)).length;
  for (const image of found) {
    if (image.unreadable) {
      skip(image.name, image.unreadable);
      continue;
    }
    if (saved.length >= MAX_ATTACHMENTS) {
      skip(image.name, `there were more than ${MAX_ATTACHMENTS} files`);
      continue;
    }
    // A type the source already gave settles the document cap before any
    // download.
    const known = image.mimeType?.split(";")[0].trim();
    if (known && isDocumentType(known) && documents() >= MAX_DOCUMENTS) {
      skip(image.name, `I read at most ${MAX_DOCUMENTS} documents at a time`);
      continue;
    }
    try {
      const response = await image.fetch();
      if (!response.ok) throw new Error(`status ${response.status}`);
      const served = (response.headers.get("content-type") ?? "")
        .split(";")[0]
        .trim();
      const mimeType = known || served;
      if (!IMAGE_TYPES.has(mimeType) && !isDocumentType(mimeType)) {
        skip(
          image.name,
          `its type, ${mimeType || "unknown"}, isn't one I can read`,
        );
        await response.body?.cancel();
        throw new Error(`type ${mimeType}`);
      }
      // A login page served in place of a file is HTML, not the format the
      // link's name claims.
      if (known && served === "text/html" && known !== "text/html") {
        skip(image.name, "the link gave a web page, not the file");
        await response.body?.cancel();
        throw new Error(`served ${served} for ${known}`);
      }
      if (isDocumentType(mimeType) && documents() >= MAX_DOCUMENTS) {
        skip(image.name, `I read at most ${MAX_DOCUMENTS} documents at a time`);
        await response.body?.cancel();
        continue;
      }
      const limit = limitOf(mimeType);
      const body = await boundedBody(response, limit);
      if (!body) {
        skip(image.name, `it's over the ${megabytes(limit)} limit`);
        throw new Error(`over ${limit} bytes`);
      }
      const name = safeName(image.name);
      saved.push({
        name,
        mimeType,
        size: body.length,
        from: image.from.slice(0, 200),
        ref: await artifacts.put(
          `attachments/${prefix}/${saved.length + 1}-${name}`,
          body,
        ),
      });
    } catch (error) {
      if (!skipped.some((s) => s.name === image.name)) {
        skip(image.name, "I couldn't download it");
      }
      log({
        msg: "kado.attachment_skipped",
        name: image.name,
        from: image.from,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return saved;
};

/**
 * The response's body, read only as far as `limit` allows: undefined when
 * it says it is, or turns out to be, bigger.
 */
const boundedBody = async (
  response: Response,
  limit: number,
): Promise<Buffer | undefined> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const chunk = StreamChunk.parse(await reader.read());
    if (chunk.done) break;
    const { value } = chunk;

    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
};

/** A file name that's safe in a path and an artifact key. */
export const safeName = (name: string) =>
  name
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 100) || "image";
