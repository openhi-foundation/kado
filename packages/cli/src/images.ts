import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { IMAGES_DIR, MAX_SOURCE_IMAGE_BYTES } from "@kado/protocol";
import type { JsonValue } from "@kado/protocol";
import { z } from "zod";

/** The image tool's input: the coordinator checks it, so any fields pass. */
const ToolInput = z.record(z.string(), z.unknown());

/**
 * The image tool's input as sent: a `source` path in the workspace becomes
 * the picture's bytes, since the coordinator, which makes the call, has no
 * view of the workspace. Only files inside it are read.
 */
export const imageInput = async (
  input: string | undefined,
  cwd: string,
): Promise<string> => {
  const parsed = ToolInput.parse(JSON.parse(input ?? "{}"));
  const source = parsed.source;
  if (typeof source !== "string") return JSON.stringify(parsed);
  const root = await realpath(cwd);
  const file = await realpath(resolve(root, source)).catch(() => {
    throw new Error(`source ${source} isn't in the workspace`);
  });
  const inside = relative(root, file);
  if (inside.startsWith("..") || resolve(inside) === inside) {
    throw new Error(`source ${source} is outside the workspace`);
  }
  if ((await lstat(file)).size > MAX_SOURCE_IMAGE_BYTES) {
    throw new Error(
      `source ${source} is over ${MAX_SOURCE_IMAGE_BYTES / 1024 / 1024} MB`,
    );
  }
  const { source: _source, ...rest } = parsed;
  return JSON.stringify({
    ...rest,
    sourceBase64: (await readFile(file)).toString("base64"),
  });
};

/**
 * What the image tool answered, with each picture saved in the workspace's
 * kado-images folder and its bytes taken out of what's printed.
 */
export const saveImages = async (
  result: JsonValue | undefined,
  cwd: string,
): Promise<JsonValue | undefined> => {
  const out = result as {
    images?: Array<{ name: string; data?: string } & Record<string, JsonValue>>;
  } | null;
  if (!out?.images) return result;
  const dir = join(cwd, IMAGES_DIR);
  if (out.images.some((i) => i.data)) {
    await mkdir(dir, { recursive: true });
    // A folder that is a link could send them anywhere.
    if ((await lstat(dir)).isSymbolicLink()) {
      throw new Error(`${IMAGES_DIR} is a link; remove it and try again`);
    }
  }
  const images = [];
  for (const { data, ...image } of out.images) {
    if (!data) {
      images.push(image);
      continue;
    }
    const name = basename(image.name).replace(/[^\w.-]/g, "_");
    await writeFile(join(dir, name), Buffer.from(data, "base64"));
    images.push({ ...image, saved: `${IMAGES_DIR}/${name}` });
  }
  return { ...out, images };
};
