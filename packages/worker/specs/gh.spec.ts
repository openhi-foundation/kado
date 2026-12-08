import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { realGh } from "../src";

describe("the agent's gh", () => {
  it("wraps the machine's own gh, never Kado's wrapper", async () => {
    const root = await mkdtemp(join(tmpdir(), "kado-gh-"));
    const bin = join(root, "kado-bin");
    const system = join(root, "usr-bin");
    for (const dir of [bin, system]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "gh"), "#!/bin/sh\n");
      await chmod(join(dir, "gh"), 0o755);
    }
    expect(realGh(bin, `${bin}:${join(root, "none")}:${system}`)).toBe(
      join(system, "gh"),
    );
    expect(realGh(bin, bin)).toBeUndefined();
  });
});
