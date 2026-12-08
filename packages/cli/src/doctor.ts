import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { createRegistry, type AdapterRegistry } from "@kado/agents";
import { checkCompatibility, PROTOCOL_VERSION } from "@kado/protocol";
import {
  CoordinatorClient,
  kadoHome,
  readWorkerConfig,
  workerConfigPath,
} from "@kado/worker";
import { readInstallation } from "./installation";

const exec = promisify(execFile);

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const check = async (
  name: string,
  run: () => Promise<string>,
): Promise<Check> => {
  try {
    return { name, ok: true, detail: await run() };
  } catch (error) {
    return {
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * Diagnose this computer's setup without printing any secret.
 */
export const runDoctor = async (
  registry?: AdapterRegistry,
): Promise<Array<Check>> => {
  const checks: Array<Check> = [];

  checks.push(
    await check("node", async () => {
      const major = Number(process.versions.node.split(".")[0]);
      if (major < 24) {
        throw new Error(`node ${process.versions.node}; need 24 or newer`);
      }
      return process.versions.node;
    }),
  );
  checks.push(
    await check("git", async () =>
      (await exec("git", ["--version"])).stdout.trim(),
    ),
  );

  const installation = await readInstallation();
  checks.push(
    await check("installation", async () => {
      if (!installation) {
        throw new Error(
          "none configured on this computer (fine for a worker-only machine)",
        );
      }
      return `${installation.name}${installation.url ? ` at ${installation.url}` : " (not deployed)"}`;
    }),
  );

  let config: Awaited<ReturnType<typeof readWorkerConfig>> | undefined;
  checks.push(
    await check("worker enrollment", async () => {
      config = await readWorkerConfig();
      // Permission bits only; group and other must have none.
      const mode = (await stat(workerConfigPath())).mode % 0o1000;
      if (mode % 0o100 !== 0) {
        throw new Error(
          `${workerConfigPath()} is readable by others (mode ${mode.toString(8)}); run chmod 600 on it`,
        );
      }
      return `${config.machineName} (${config.workerId}) in ${kadoHome()}`;
    }),
  );

  if (config) {
    const enrolled = config;
    checks.push(
      await check("coordinator", async () => {
        const health = await new CoordinatorClient(
          enrolled.coordinatorUrl,
        ).health();
        const compatible = checkCompatibility(
          PROTOCOL_VERSION,
          health.protocol,
        );
        if (!compatible.compatible) throw new Error(compatible.message);
        return `${enrolled.coordinatorUrl} (coordinator ${health.coordinatorVersion}, protocol ${health.protocol.min} to ${health.protocol.max})`;
      }),
    );
    checks.push(
      await check("worker identity", async () => {
        const me = await new CoordinatorClient(
          enrolled.coordinatorUrl,
          enrolled.token,
        ).whoami();
        return `accepted as ${me.machineName}`;
      }),
    );
    for (const [name, repo] of Object.entries(enrolled.repositories)) {
      checks.push(
        await check(`repository ${name}`, async () => {
          const top = (
            await exec("git", ["rev-parse", "--show-toplevel"], {
              cwd: repo.path,
            })
          ).stdout.trim();
          return top;
        }),
      );
    }
  }

  const agents = registry ?? createRegistry(config?.agents);
  for (const { adapter, discovery } of await agents.discoverAll()) {
    checks.push({
      name: `agent ${adapter.id}`,
      ok: discovery.installed,
      detail: discovery.installed
        ? `version ${discovery.version ?? "unknown"}${adapter.capabilities.resume ? ", can resume" : ", cannot resume"}`
        : (discovery.detail ?? "not installed"),
    });
  }

  return checks;
};
