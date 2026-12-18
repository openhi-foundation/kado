import type { JsonValue } from "@kado/protocol";

/**
 * Kado's security lines: one JSON line per guard decision (`kado.guard`)
 * and per decoy found (`kado.decoy_hit`), which CloudWatch metric filters
 * count for the alarms. Written to stdout as they are: a Lambda's
 * console.log puts a timestamp and request id in front, and a JSON
 * metric filter only reads a line that is JSON alone.
 */

export type SecurityLine =
  | {
      readonly msg: "kado.guard";
      readonly decision: string;
      readonly rule: string;
      readonly [field: string]: JsonValue;
    }
  | { readonly msg: "kado.decoy_hit"; readonly [field: string]: JsonValue };

const stdout = (line: string) => {
  process.stdout.write(`${line}\n`);
};

let sink: (line: string) => void = stdout;

/** Where the lines go; specs collect them. Undefined puts back stdout. */
export const setSecurityLog = (next?: (line: string) => void) => {
  sink = next ?? stdout;
};

export const securityLog = (line: SecurityLine) => {
  sink(
    JSON.stringify(
      line.msg === "kado.decoy_hit" ? { ...line, level: "error" } : line,
    ),
  );
};

/** The rule a scan hit is held or refused under: a decoy is its own. */
export const hitRule = (hits: ReadonlyArray<{ rule: string }>): string =>
  hits.some((h) => h.rule === "decoy") ? "decoy" : `secret:${hits[0].rule}`;

/** The owner a repository or a Slack workspace belongs to, for the lines. */
export const ownerOf = (repository: string | undefined) =>
  repository?.split("/")[0] || undefined;
