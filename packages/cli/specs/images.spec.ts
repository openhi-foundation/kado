import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { imageInput, saveImages } from "../src/images";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kado-img-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("kado assistant image", () => {
  it("sends a workspace picture's bytes in place of its path", async () => {
    await writeFile(join(dir, "hero.png"), "bytes");
    const sent = JSON.parse(
      await imageInput('{"prompt":"x","source":"hero.png"}', dir),
    );
    expect(sent.source).toBeUndefined();
    expect(Buffer.from(sent.sourceBase64, "base64").toString()).toBe("bytes");
  });

  it("won't read a file outside the workspace", async () => {
    const outside = await mkdtemp(join(tmpdir(), "kado-out-"));
    await writeFile(join(outside, "secret.png"), "secret");
    await symlink(join(outside, "secret.png"), join(dir, "link.png"));
    await expect(
      imageInput('{"source":"../../../etc/hostname"}', dir),
    ).rejects.toThrow();
    await expect(imageInput('{"source":"link.png"}', dir)).rejects.toThrow(
      "outside the workspace",
    );
    await rm(outside, { recursive: true, force: true });
  });

  it("saves pictures in kado-images and prints without their bytes", async () => {
    const out = (await saveImages(
      {
        images: [
          { name: "01-hero.png", url: "https://cdn/x", data: "cGljdHVyZQ==" },
          { name: "../escape.png", data: "cGljdHVyZQ==" },
          { name: "03-kept.png" },
        ],
      },
      dir,
    )) as { images: Array<Record<string, unknown>> };
    expect(
      await readFile(join(dir, "kado-images", "01-hero.png"), "utf8"),
    ).toBe("picture");
    expect(out.images[0]).toEqual({
      name: "01-hero.png",
      url: "https://cdn/x",
      saved: "kado-images/01-hero.png",
    });
    expect(out.images[1].saved).toBe("kado-images/escape.png");
    expect(out.images[2]).toEqual({ name: "03-kept.png" });
  });

  it("passes refusals through untouched, and won't write through a link", async () => {
    expect(await saveImages({ refused: "no" }, dir)).toEqual({ refused: "no" });
    const elsewhere = await mkdtemp(join(tmpdir(), "kado-out-"));
    await symlink(elsewhere, join(dir, "kado-images"));
    await expect(
      saveImages({ images: [{ name: "a.png", data: "YQ==" }] }, dir),
    ).rejects.toThrow("link");
    await mkdir(join(dir, "x"));
    await rm(elsewhere, { recursive: true, force: true });
  });
});
