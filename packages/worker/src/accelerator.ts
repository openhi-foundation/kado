import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

/** What a lock's holder may write in the file, for people to read. */
const LockOwner = z.object({
  owner: z.unknown().optional(),
  name: z.unknown().optional(),
  pid: z.union([z.string(), z.number()]).optional(),
});

/**
 * The machine-wide lock on a computer's accelerator (its GPU or Apple
 * silicon), shared by every job that needs it whole, such as model
 * training. Each job takes an exclusive, non-blocking flock on one file for
 * its whole run and writes who it is inside, for people only; the kernel
 * drops the lock when the holder dies. Kado checks it before claiming local
 * work and holds it while a local model runs, so neither side has to
 * schedule around the other.
 *
 * Node has no flock, and Kado adds no native modules, so this uses what the
 * machine has: `lockf` on macOS (BSD's, which locks with flock) and `flock`
 * from util-linux on Linux. Both exit 75 when someone else holds the lock.
 */
export const BUSY_EXIT = 75;

/** Where the lock lives unless the worker's config says. */
export const defaultAcceleratorLock = (
  os: NodeJS.Platform = platform(),
  env: Record<string, string | undefined> = process.env,
): string =>
  os === "darwin"
    ? join(
        homedir(),
        "Library",
        "Application Support",
        "OpenHI",
        "accelerator.lock",
      )
    : join(
        env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
        "openhi",
        "accelerator.lock",
      );

/** The command that runs `command` holding an exclusive lock on `file`, or exits 75 at once. */
export const lockCommand = (
  file: string,
  command: ReadonlyArray<string>,
  os: NodeJS.Platform = platform(),
): Array<string> =>
  os === "darwin" || os === "freebsd" || os === "openbsd"
    ? ["lockf", "-s", "-t", "0", "-k", file, ...command]
    : ["flock", "-n", "-E", String(BUSY_EXIT), file, ...command];

/** Who holds the lock, from what they wrote in the file, if it says. */
export const ownerOf = async (file: string): Promise<string | undefined> => {
  try {
    const text = (await readFile(file, "utf8")).trim();
    if (!text) return undefined;
    try {
      const meta = LockOwner.parse(JSON.parse(text));
      const name = meta.owner ?? meta.name;
      if (typeof name === "string" && name) {
        return meta.pid ? `${name} (pid ${String(meta.pid)})` : name;
      }
    } catch {
      // Not JSON: the first line is all there is to go on.
    }
    return text.split("\n")[0].slice(0, 100);
  } catch {
    return undefined;
  }
};

const run = (argv: ReadonlyArray<string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });

export type LockState =
  { readonly held: false } | { readonly held: true; readonly owner?: string };

/**
 * Whether someone holds the lock right now. Trying it takes it for a
 * moment, as any flock check must; a job starting in that instant sees it
 * busy once.
 */
export const probeLock = async (
  file: string,
  os: NodeJS.Platform = platform(),
): Promise<LockState> => {
  await mkdir(dirname(file), { recursive: true });
  const code = await run(lockCommand(file, ["true"], os));
  if (code === 0) return { held: false };
  if (code === BUSY_EXIT) return { held: true, owner: await ownerOf(file) };
  throw new Error(`checking ${file} failed (exit ${code})`);
};

/** The lock, held by a small child process until released. */
export interface HeldLock {
  release(): Promise<void>;
}

/**
 * Take the lock for a run: a child process holds it and writes `meta` into
 * the file once it has it (never before, so a holder's note is never
 * truncated by someone who lost). It lives until released, or until this
 * process dies and its stdin closes. The agent's processes are this
 * process's children, not the holder's, so they never inherit the lock.
 * Resolves undefined when someone else holds it.
 */
export const holdLock = async (
  file: string,
  meta: Record<string, unknown>,
  os: NodeJS.Platform = platform(),
): Promise<HeldLock | undefined> => {
  await mkdir(dirname(file), { recursive: true });
  // Under the lock: write who holds it, say so, then wait on stdin, which
  // closes when Kado releases it or dies.
  const script =
    'printf "%s\\n" "$KADO_LOCK_META" > "$KADO_LOCK_FILE" && echo held && exec cat >/dev/null';
  const argv = lockCommand(file, ["/bin/sh", "-c", script], os);
  const child: ChildProcess = spawn(argv[0], argv.slice(1), {
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      ...process.env,
      KADO_LOCK_META: JSON.stringify(meta),
      KADO_LOCK_FILE: file,
    },
  });
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
  });
  const held = await new Promise<boolean>((resolve, reject) => {
    let out = "";
    child.once("error", reject);
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("held")) resolve(true);
    });
    void exited.then((code) => {
      if (code === BUSY_EXIT) resolve(false);
      else reject(new Error(`holding ${file} failed (exit ${code})`));
    });
  });
  if (!held) return undefined;
  // The holder lives as long as this process, not past it.
  child.unref();
  return {
    release: async () => {
      child.stdin!.end();
      const timer = setTimeout(() => child.kill("SIGTERM"), 2_000);
      await exited;
      clearTimeout(timer);
    },
  };
};
