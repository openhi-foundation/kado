import type { EgressControl, EgressRequest } from "../regulated";
import {
  EgressSync,
  egressConfigFromEnv,
  type EgressConfig,
  type EgressSyncOptions,
} from "./sync";

const policyErrors = new WeakSet<Error>();

const log = (message: string, data?: Record<string, unknown>) =>
  console.log(JSON.stringify({ msg: message, ...data }));

const wrapPolicyCall =
  <A, R>(fn: (arg: A) => R | Promise<R>): ((arg: A) => Promise<R>) =>
  async (arg) => {
    try {
      return await fn(arg);
    } catch (error) {
      if (error instanceof Error) {
        policyErrors.add(error);
      }

      throw error;
    }
  };

let installed: Pick<EgressSyncOptions, "egressControls" | "protectedOwner"> =
  {};

let controlsVersion = 0;

/**
 * Changes whenever product controls are installed, so a caller caching an
 * EgressSync can tell that its controls are stale and build it again.
 */
export const egressControlsVersion = (): number => controlsVersion;

const resolveControls = (list = installed.egressControls) =>
  list?.map((c) => ({
    name: c.name,
    check: wrapPolicyCall((req: EgressRequest) => c.check(req)),
  }));

const resolveOwner = (fn = installed.protectedOwner) =>
  fn ? wrapPolicyCall(fn) : undefined;

/**
 * Product-supplied egress controls consulted when syncing pool allowlists;
 * install before handling events.
 */
export const installEgressControls = (
  controls: ReadonlyArray<EgressControl> | undefined,
  { protectedOwner }: Pick<EgressSyncOptions, "protectedOwner"> = {},
): void => {
  installed = controls ? { egressControls: controls, protectedOwner } : {};
  controlsVersion += 1;
};

/**
 * Builds the runtime egress sync from environment configuration and installed
 * product egress controls, or undefined when egress enforcement is off.
 */
export const createEgressSync = (
  deps: Omit<EgressSyncOptions, "config"> & {
    readonly config?: EgressConfig;
    readonly env?: NodeJS.ProcessEnv;
  },
): EgressSync | undefined => {
  const config = deps.config ?? egressConfigFromEnv(deps.env);

  if (!config) {
    return undefined;
  }

  const { env: _env, ...rest } = deps;

  return new EgressSync({
    ...rest,
    config,
    egressControls: resolveControls(deps.egressControls),
    protectedOwner: resolveOwner(deps.protectedOwner),
    log: deps.log ?? log,
  });
};

const isTargetFailure = (error: Error) => {
  log("egress sync failed", { error: error.message });

  return (
    error instanceof AggregateError &&
    error.message.startsWith("egress allowlist sync failed for ") &&
    !policyErrors.has(error)
  );
};

/**
 * Syncs the egress allowlist when configured. Transient AWS target failures
 * keep the proxy's previous rules until the next pass, while policy and
 * control failures propagate fail-closed.
 */
export const syncEgress = async (
  sync: Pick<EgressSync, "sync"> | undefined,
): Promise<void> => {
  if (!sync) {
    return;
  }

  try {
    await sync.sync();
  } catch (error) {
    if (!(error instanceof Error)) {
      log("egress sync failed", { error: String(error) });

      throw error;
    }

    if (!isTargetFailure(error)) {
      throw error;
    }
  }
};
