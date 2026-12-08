import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * Where the install lives: the container's own disk, not the pool's tools
 * mount under /opt/kado that every worker of the pool shares.
 */
export const CLAUDE_INSTALL_ROOT = "/usr/local/lib/kado-claude";

/** What the install of Claude Code came to, for `discover` to report. */
export interface ClaudeInstallStatus {
  readonly state: "installing" | "installed" | "failed" | "off";
  readonly detail: string;
  /** The version installed; set when state is "installed". */
  readonly version?: string;
}

let current: ClaudeInstallStatus | undefined;

/** The install's outcome in this process; undefined when none was tried. */
export const claudeInstallStatus = (): ClaudeInstallStatus | undefined =>
  current;

/** For specs. */
export const resetClaudeInstallStatus = () => {
  current = undefined;
};

export interface EnsureClaudeCodeOptions {
  /** The version the image pins (CLAUDE_CODE_VERSION). */
  readonly version: string;
  /** Where versions are installed; root's, on the worker's local disk. */
  readonly installRoot?: string;
  readonly log?: (message: string) => void;
  /** Runs npm; replaced in specs. */
  readonly npm?: (args: ReadonlyArray<string>) => Promise<void>;
  /**
   * Moves the installed tree from `staging` to `prefix` owned by root, with
   * no write bit for anyone else; replaced in specs. The real one is the
   * image's kado-claude-seal, which the worker runs through sudo.
   */
  readonly seal?: (staging: string, prefix: string) => Promise<void>;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** The environment npm runs in: no credentials from the worker's own. */
const installEnv = (): NodeJS.ProcessEnv => {
  const keep =
    /^(PATH|HOME|TMPDIR|LANG|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|(HTTPS?|NO)_PROXY|npm_config_.*)$/i;
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => keep.test(name)),
  );
};

/**
 * Claude Code is under Anthropic's own terms, so the published worker image
 * doesn't carry it: the worker installs the pinned version onto its own
 * disk each time a container starts. The tree is root's and the agent user
 * can only read and run it, so nothing shared or writable by an agent is
 * ever executed. Never throws; a failure (no network, blocked egress) is
 * kept as the status, and the other agents run meanwhile.
 */
export const ensureClaudeCode = async (
  options: EnsureClaudeCodeOptions,
): Promise<ClaudeInstallStatus> => {
  const log = options.log ?? (() => undefined);
  const prefix = join(
    options.installRoot ?? CLAUDE_INSTALL_ROOT,
    options.version,
  );
  const bin = join(prefix, "node_modules", ".bin", "claude");
  const npm =
    options.npm ??
    (async (args) => {
      await exec("npm", [...args], {
        timeout: 5 * 60_000,
        env: installEnv(),
      });
    });
  const seal =
    options.seal ??
    (async (staging, target) => {
      await exec("sudo", [
        "-n",
        "/usr/local/sbin/kado-claude-seal",
        staging,
        target,
      ]);
    });
  try {
    if (!(await exists(bin))) {
      current = {
        state: "installing",
        detail: `installing Claude Code ${options.version}`,
      };
      log(`${current.detail} into ${prefix}`);
      const staging = await mkdtemp(join(tmpdir(), "kado-claude-"));
      try {
        await mkdir(staging, { recursive: true });
        await npm([
          "install",
          "--prefix",
          staging,
          "--no-fund",
          "--no-audit",
          `@anthropic-ai/claude-code@${options.version}`,
        ]);
        if (!(await exists(join(staging, "node_modules", ".bin", "claude")))) {
          throw new Error(`claude was not created in ${staging}`);
        }
        await seal(staging, prefix);
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      if (!(await exists(bin))) throw new Error(`${bin} was not created`);
    }
    process.env.KADO_CLAUDE_BIN = bin;
    current = {
      state: "installed",
      version: options.version,
      detail: `Claude Code ${options.version} from ${prefix}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    current = {
      state: "failed",
      detail: `Claude Code ${options.version} could not be installed (${reason.split("\n")[0]}); check that the pool's egress allows registry.npmjs.org`,
    };
  }
  log(current.detail);
  return current;
};
