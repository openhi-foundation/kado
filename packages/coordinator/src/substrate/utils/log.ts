import { error, log } from "node:console";

/** Serialize only at the console boundary. Producers can supply richer values
 * (for example, Dates), and injected loggers receive the original fields. */
export function writeEvent<Fields extends Record<string, unknown>>(
  event: Fields,
  logger?: (line: Fields) => void,
): void {
  if (logger !== undefined) {
    logger(event);

    return;
  }

  log(JSON.stringify(event));
}

type LogFields = Parameters<typeof writeEvent>[0];

export function writeError(event: LogFields): void {
  error(JSON.stringify(event));
}

export type EventLogger = NonNullable<Parameters<typeof writeEvent>[1]>;

export type MessageLogger = (message: string, data?: LogFields) => void;
