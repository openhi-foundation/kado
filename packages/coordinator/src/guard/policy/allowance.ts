import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { describeHits } from "@kado/protocol";
import type { OutboundHit } from "@kado/protocol";

/**
 * What's allowed past the scan: everything (`true`, for what Kado sends
 * itself and for a post a person allowed), or only the held parts of a
 * publish a person allowed, by fingerprint.
 */
const allowed = new AsyncLocalStorage<true | ReadonlySet<string>>();

/** Send what a person allowed, past the scan that held it. */
export const withOutboundAllowed = <T>(work: () => Promise<T>): Promise<T> =>
  allowed.run(true, work);

/**
 * Publish again with only these held parts let through. Everything else
 * the publish sends (other files, the commit message, the branch, the PR
 * description) is still scanned.
 */
export const withOutboundAllowedFor = <T>(
  fingerprints: ReadonlyArray<string>,
  work: () => Promise<T>,
): Promise<T> => allowed.run(new Set(fingerprints), work);

/**
 * The QA login values of the run being published, when it had the browser:
 * every file and text it sends is matched against them exactly.
 */
export const runSecrets = new AsyncLocalStorage<ReadonlyArray<string>>();

/** Publish with these run secret values scanned for, exactly, in all of it. */
export const withRunSecrets = <T>(
  values: ReadonlyArray<string>,
  work: () => Promise<T>,
): Promise<T> => runSecrets.run(values, work);

export const outboundIsAllowed = () => allowed.getStore() === true;

/** Whether some allow is in force here, blanket or by fingerprint. */
export const outboundAllowScope = () => allowed.getStore() !== undefined;

/** One held part of a publish: where it was and its exact text. */
export const heldFingerprint = (where: string, text: string) =>
  createHash("sha256").update(`${where}\n${text}`).digest("hex").slice(0, 32);

const heldIsAllowed = (fingerprint: string) => {
  const store = allowed.getStore();

  return store === true || (store !== undefined && store.has(fingerprint));
};

/** A publish that carries something like a secret in a file, stopped before it went. */
export class OutboundHeld extends Error {
  /** This held part, so an Allow lets only it through. */
  public readonly fingerprint: string;

  public constructor(
    public readonly hits: ReadonlyArray<OutboundHit>,
    /** Where it was, such as "src/config.ts"; never the value. */
    public readonly where: string,
    /** What was held, for its fingerprint only; never kept. */
    text = "",
  ) {
    super(`held: ${where} contains ${describeHits(hits)}`);
    this.fingerprint = heldFingerprint(where, text);
  }
}

/** Throws OutboundHeld unless a person allowed exactly this part. */
export const holdUnlessAllowed = (
  hits: ReadonlyArray<OutboundHit>,
  where: string,
  text: string,
) => {
  if (!hits.length) {
    return;
  }

  const held = new OutboundHeld(hits, where, text);

  if (!heldIsAllowed(held.fingerprint)) {
    throw held;
  }
};
