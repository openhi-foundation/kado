import type { Worker } from "@kado/worker";

/**
 * Ctrl+C and shutdown (a container replaced, a service stopped) both finish
 * or hand back the current assignment within the drain window. A terminal
 * can deliver one Ctrl+C twice, so only the first signal counts.
 */
export const drainOnShutdown = (
  worker: Pick<Worker, "drain">,
  print: (line: string) => void,
  drainMs = Number(process.env.KADO_DRAIN_MS ?? 100_000),
) => {
  let draining = false;

  const shutDown = () => {
    if (draining) {
      return;
    }

    draining = true;
    print(
      `stopping: a run under way has ${drainMs / 1000}s to finish, then is handed back`,
    );
    void worker.drain(drainMs);
  };

  process.on("SIGINT", shutDown);
  process.on("SIGTERM", shutDown);

  return shutDown;
};
