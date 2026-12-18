import { afterEach, expect, it } from "bun:test";
import { drainOnShutdown } from "../src/shutdown";

let shutDown: (() => void) | undefined;

afterEach(() => {
  if (shutDown) {
    process.off("SIGINT", shutDown);
    process.off("SIGTERM", shutDown);
  }
});

it("drains once however many shutdown signals arrive", () => {
  const drains: number[] = [];
  const lines: string[] = [];
  const worker = {
    drain: async (graceMs: number) => {
      drains.push(graceMs);
    },
  };

  shutDown = drainOnShutdown(worker, (line) => lines.push(line), 5000);
  // One terminal Ctrl+C can reach the process twice, and a stop can follow it.
  process.emit("SIGINT");
  process.emit("SIGINT");
  process.emit("SIGTERM");

  expect(drains).toEqual([5000]);
  expect(lines).toEqual([
    "stopping: a run under way has 5s to finish, then is handed back",
  ]);
});
