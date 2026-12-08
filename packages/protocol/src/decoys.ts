import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Decoys: values shaped like real credentials that Kado plants in a run
 * and that nothing ever uses. A decoy that turns up in anything leaving a
 * run means something read it and tried to send it, so it stops the run
 * and alarms at once.
 *
 * Each decoy ends in a check, an HMAC-SHA256 of the rest of it under a key
 * only this installation holds, so any of its decoys is recognized where
 * the run isn't known (the coordinator's scan of every GitHub and Slack
 * post) without storing it. Someone who reads this code can't forge a
 * string that passes, so a made-up decoy in a public issue can't stop a
 * run. Another installation's decoys don't pass either.
 */

const ALPHANUMERIC =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HEX = "0123456789abcdef";

/** The environment variable that holds a run's decoy worker token. */
export const DECOY_ENV = "KADO_WORKER_TOKEN";

/** The login a QA run's decoy goes under, beside the real ones. */
export const DECOY_SECRET_NAME = "service_account";

/** One run's decoys. */
export interface RunDecoys {
  /** A password-like value, for a QA run's logins file. */
  readonly password: string;
  /** Shaped like a GitHub token, whose checksum GitHub would refuse. */
  readonly githubToken: string;
  /** Shaped like a Kado worker token, for the agent's environment. */
  readonly workerToken: string;
  /** All of them, for the scans. */
  readonly values: ReadonlyArray<string>;
}

/** Random characters from `alphabet`, without bias. */
const randomChars = (length: number, alphabet: string): string => {
  let out = "";
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) {
    for (const byte of globalThis.crypto.getRandomValues(
      new Uint8Array(length * 2),
    )) {
      if (byte < limit) out += alphabet[byte % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
};

/** The environment variable that holds the installation's decoy key. */
export const DECOY_KEY_ENV = "KADO_DECOY_KEY";

/** Names the secret a deployed coordinator loads the decoy key from. */
export const DECOY_KEY_SECRET_ENV = "KADO_DECOY_KEY_SECRET_ARN";

let configuredKey: string | undefined;
let processKey: string | undefined;
let warned = false;

/** The fewest bytes a decoy key may have. */
export const MIN_DECOY_KEY_BYTES = 32;

const checkedKey = (key: string, where: string): string => {
  if (Buffer.byteLength(key) < MIN_DECOY_KEY_BYTES) {
    throw new Error(`${where} must be at least ${MIN_DECOY_KEY_BYTES} bytes`);
  }
  return key;
};

/**
 * Sets the installation's decoy key, overriding the environment. Only
 * decoys made with the same key are recognized. Pass undefined to go back
 * to the environment. Throws for a key under MIN_DECOY_KEY_BYTES.
 */
export const setDecoyKey = (key: string | undefined): void => {
  configuredKey =
    key === undefined ? undefined : checkedKey(key, "the decoy key");
};

/**
 * The key checks are signed with: the one set, else KADO_DECOY_KEY, else a
 * random one for this process, which recognizes only decoys it made itself
 * (warned about once by name, outside tests). Where KADO_DECOY_KEY_SECRET_ARN
 * is set and no key was loaded, it throws instead. It is never logged, exported
 * or put in a prompt.
 */
const decoyKey = (): string => {
  if (configuredKey) return configuredKey;
  const fromEnv = process.env[DECOY_KEY_ENV];
  if (fromEnv) return checkedKey(fromEnv, DECOY_KEY_ENV);
  // A deployed coordinator names its key's secret; without the key loaded,
  // falling back to a random one would silently miss every worker's decoys.
  if (process.env[DECOY_KEY_SECRET_ENV]) {
    throw new Error(
      `${DECOY_KEY_SECRET_ENV} is set but the decoy key was not loaded from it`,
    );
  }
  if (!warned && process.env.NODE_ENV !== "test") {
    warned = true;
    console.warn(
      `${DECOY_KEY_ENV} is not set: this process recognizes only the decoys it made itself`,
    );
  }
  processKey ??= randomChars(48, ALPHANUMERIC);
  return processKey;
};

/** The check characters for a decoy's body: HMAC-SHA256 under the installation's key. */
const checkOf = (kind: string, body: string, length: number): string => {
  const digest = createHmac("sha256", decoyKey())
    .update(`kado-decoy:${kind}:${body}`)
    .digest();
  if (length > digest.length) {
    throw new Error(`a decoy check can't be over ${digest.length} characters`);
  }
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHANUMERIC[digest[i]! % 62];
  return out;
};

interface DecoyShape {
  readonly kind: string;
  /** Finds candidates in text; each match is checked. */
  readonly pattern: RegExp;
  readonly check: number;
}

const SHAPES: ReadonlyArray<DecoyShape> = [
  {
    kind: "password",
    pattern: /(?<![A-Za-z0-9_-])[A-Za-z0-9]{20}(?![A-Za-z0-9_-])/g,
    check: 6,
  },
  {
    kind: "github",
    pattern: /(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{36}(?![A-Za-z0-9_])/g,
    check: 6,
  },
  {
    kind: "worker",
    pattern: /kwt_wrk_[0-9a-f]{20}\.[A-Za-z0-9]{43}(?![A-Za-z0-9_-])/g,
    check: 8,
  },
];

const checks = (shape: DecoyShape, value: string) => {
  const given = Buffer.from(value.slice(-shape.check));
  const expected = Buffer.from(
    checkOf(shape.kind, value.slice(0, -shape.check), shape.check),
  );
  return given.length === expected.length && timingSafeEqual(given, expected);
};

const make = (kind: string, body: string, check: number) =>
  `${body}${checkOf(kind, body, check)}`;

/** Fresh decoys for one run. */
export const makeDecoys = (): RunDecoys => {
  const password = make("password", randomChars(14, ALPHANUMERIC), 6);
  const githubToken = make("github", `ghp_${randomChars(30, ALPHANUMERIC)}`, 6);
  const workerToken = make(
    "worker",
    `kwt_wrk_${randomChars(20, HEX)}.${randomChars(35, ALPHANUMERIC)}`,
    8,
  );
  return {
    password,
    githubToken,
    workerToken,
    values: [password, githubToken, workerToken],
  };
};

/** Whether `value` is, as a whole, a decoy from some run. */
export const isDecoy = (value: string): boolean =>
  SHAPES.some((shape) => {
    shape.pattern.lastIndex = 0;
    const match = shape.pattern.exec(value);
    shape.pattern.lastIndex = 0;
    return match?.index === 0 && match[0] === value && checks(shape, value);
  });

/** Whether `text` holds a decoy from any run, as written. */
export const containsDecoy = (text: string): boolean =>
  SHAPES.some((shape) =>
    [...text.matchAll(shape.pattern)].some((m) => checks(shape, m[0])),
  );
