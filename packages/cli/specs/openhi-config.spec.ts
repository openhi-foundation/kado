import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { kadoUrl } from "../src/openhi-config";

const homes: Array<string> = [];
const home = async (config?: string) => {
  const dir = await mkdtemp(join(tmpdir(), "kado-openhi-"));
  homes.push(dir);
  if (config !== undefined) {
    await mkdir(join(dir, ".openhi"));
    await writeFile(join(dir, ".openhi", "config.json"), config);
  }
  return dir;
};
afterEach(async () => {
  await Promise.all(homes.splice(0).map((d) => rm(d, { recursive: true })));
});

const CONFIG = JSON.stringify({
  activeProfile: "dev",
  profiles: {
    dev: { kadoUrl: "https://kado.dev.example" },
    prod: { kadoUrl: "https://kado.example" },
  },
});

describe("the CLI's Kado URL", () => {
  it("reads the active profile when KADO_URL is unset", async () => {
    expect(kadoUrl({}, await home(CONFIG))).toBe("https://kado.dev.example");
  });

  it("prefers KADO_URL", async () => {
    expect(kadoUrl({ KADO_URL: "http://local" }, await home(CONFIG))).toBe(
      "http://local",
    );
  });

  it("is unset with a missing, invalid or incomplete config", async () => {
    expect(kadoUrl({}, await home())).toBeUndefined();
    expect(kadoUrl({}, await home("{nope"))).toBeUndefined();
    expect(
      kadoUrl({}, await home(JSON.stringify({ activeProfile: "x" }))),
    ).toBeUndefined();
  });
});
