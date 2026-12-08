import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

/** The image's folder hand-over, with /work moved and chown echoed. */
const kadoOwn = async () => {
  const script = await readFile(
    join(__dirname, "..", "..", "..", "infra", "worker", "kado-own"),
    "utf8",
  );
  // Canonical: on macOS tmpdir() is under /var, a link to /private/var, which
  // realpath and pwd -P resolve, so the /work/ prefix would not match.
  const root = await realpath(await mkdtemp(join(tmpdir(), "kado-own-")));
  const work = join(root, "work");
  await mkdir(join(work, "tree"), { recursive: true });
  const path = join(root, "kado-own");
  await writeFile(
    path,
    script
      .replaceAll("/work/", `${work}/`)
      .replaceAll("/usr/bin/chown", "/bin/echo chown"),
  );
  const run = (...args: Array<string>) => runWith(undefined, ...args);
  const runWith = (
    env: NodeJS.ProcessEnv | undefined,
    ...args: Array<string>
  ) => {
    const out = spawnSync("/bin/sh", [path, ...args], {
      encoding: "utf8",
      env,
    });
    return { code: out.status, out: out.stdout.trim(), err: out.stderr.trim() };
  };
  return { run, runWith, work, root };
};

describe("handing a worktree to the agent", () => {
  it("changes only what the worker owns, without following links", async () => {
    const { run, work } = await kadoOwn();
    expect(run(join(work, "tree")).out).toBe(
      `chown -R -h --from=node agent -- ${join(work, "tree")}`,
    );
  });

  it("refuses anything but one folder inside /work", async () => {
    const { run, work, root } = await kadoOwn();
    await symlink("/etc", join(work, "away"));
    await mkdir(join(root, "outside"));
    for (const args of [
      [],
      [join(work, "tree"), join(work, "tree")],
      [work],
      [join(root, "outside")],
      [join(work, "tree", "..", "..", "outside")],
      [join(work, "away")],
      [join(work, "missing")],
    ]) {
      const out = run(...args);
      expect([args, out.code, out.out]).toEqual([args, 2, ""]);
      expect(out.err).toStartWith("kado: ");
    }
  });

  it("falls back to a physical cd when realpath is missing", async () => {
    const { runWith, work, root } = await kadoOwn();
    const empty = join(root, "empty");
    await mkdir(empty);
    const tree = join(work, "tree");
    const env = { PATH: empty, CDPATH: work };
    expect(runWith(env, "tree").out).toBe("");
    expect(runWith(env, tree).out).toBe(
      `chown -R -h --from=node agent -- ${tree}`,
    );
    const out = runWith(env, join(work, "missing"));
    expect([out.code, out.err]).toEqual([2, "kado: no such folder"]);
  });

  it("refuses a path that exists but is not a folder", async () => {
    const { run, work } = await kadoOwn();
    const file = join(work, "file");
    await writeFile(file, "");
    const out = run(file);
    expect([out.code, out.out, out.err]).toEqual([
      2,
      "",
      "kado: no such folder",
    ]);
  });
});
