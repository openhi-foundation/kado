import { containsDecoy } from "./decoys";

/**
 * The outbound secret scan: one check on everything that leaves a run
 * through Kado (posts, issue bodies, PR descriptions, committed files,
 * fetched URLs, network commands). A hit names the rule, never the value.
 */

/**
 * What the text is, which decides the rules that apply. Prose (posts and
 * descriptions) also gets the blob rules. A committed file gets only real
 * secret shapes and the run's own values: code is full of hashes,
 * lockfile integrity strings and test fixtures that look like blobs.
 */
export type OutboundWhere = "prose" | "file" | "url" | "command";

export interface OutboundRule {
  readonly id: string;
  /** What it found, for the person asked about it. */
  readonly description: string;
  readonly pattern: RegExp;
  /** Prose only: the blob rules. */
  readonly proseOnly?: boolean;
  /**
   * Skip a match that looks like an example or a placeholder; `text` and
   * `index` place it, for a rule that reads what follows.
   */
  readonly allow?: (match: string, text: string, index: number) => boolean;
  /**
   * A committed file under a test fixture path may carry it: test suites
   * ship sample JWTs and throwaway keys.
   */
  readonly fixtureOk?: boolean;
}

/** A value made of one repeated or obviously fake run, such as xxxx or 0000. */
const placeholder = (value: string) =>
  /(x{8,}|X{8,}|0{12,}|\*{6,}|\.{6,}|(EXAMPLE|example|REDACTED|redacted|placeholder|PLACEHOLDER))/.test(
    value,
  );

/**
 * A JWT everyone has seen: jwt.io's sample and the like, whose claims are
 * the documentation's (sub 1234567890, John Doe), or a placeholder.
 */
const sampleJwt = (value: string): boolean => {
  if (placeholder(value)) return true;
  const [, payload] = value.split(".");
  try {
    // atob, not Buffer: the protocol package also runs in the browser.
    const claims = atob((payload ?? "").replace(/-/g, "+").replace(/_/g, "/"));
    return /"sub"\s*:\s*"1234567890"|John Doe|"name"\s*:\s*"(test|example)/i.test(
      claims,
    );
  } catch {
    return false;
  }
};

/**
 * A private key block that is plainly an example: a placeholder inside
 * it, or nothing but an ellipsis where the key would be
 * (`-----BEGIN PRIVATE KEY-----\n...`).
 */
const sampleKey = (match: string, text: string, index: number): boolean => {
  const rest = text.slice(index + match.length);
  const end = rest.search(/-----END [A-Z0-9 ]*PRIVATE KEY/);
  const block = end === -1 ? rest.slice(0, 200) : rest.slice(0, end);
  const body = block.replace(/\\n|\s/g, "");
  // A real PEM key carries a substantial base64 body; a placeholder word or
  // ellipsis alongside real key lines must never suppress detection.
  const keyLines = block
    .split(/\\n|\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9+/=]{4,}$/.test(l) && !placeholder(l));
  const joined = keyLines.join("");
  if (joined.length >= 40 && !lowEntropy(joined)) return false;
  return (
    placeholder(block) || /^(\.{3,}|…)/.test(body) || (end !== -1 && !body)
  );
};

/** Paths of test fixtures, where sample tokens and keys belong. */
export const FIXTURE_PATH =
  /(^|\/)(specs?|tests?|__tests__|__fixtures__|fixtures|testdata|test-data)\//i;

/** A run of a few characters over and over (a divider, padding) carries nothing. */
const lowEntropy = (value: string) => new Set(value).size < 8;

/**
 * Token shapes, gitleaks-style: each is specific enough that a match is
 * almost certainly the real thing.
 */
export const OUTBOUND_RULES: ReadonlyArray<OutboundRule> = [
  {
    id: "github-token",
    description: "a GitHub token",
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
    allow: placeholder,
  },
  {
    id: "aws-access-key",
    description: "an AWS access key id",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
    allow: placeholder,
  },
  {
    id: "aws-secret-key",
    description: "an AWS secret access key",
    pattern:
      /aws_?secret_?access_?key["'\s]*[:=]\s*["']?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi,
    allow: placeholder,
  },
  {
    id: "api-key",
    description: "an API key (sk-...)",
    pattern: /\bsk-(?:ant-|proj-|live_|test_)?[A-Za-z0-9_-]{32,}\b/g,
    allow: placeholder,
  },
  {
    id: "slack-token",
    description: "a Slack token",
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
    allow: placeholder,
  },
  {
    id: "jwt",
    description: "a JSON Web Token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    allow: sampleJwt,
    fixtureOk: true,
  },
  {
    id: "private-key",
    description: "a private key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
    allow: sampleKey,
    fixtureOk: true,
  },
  {
    id: "base64-blob",
    description: "a large base64 blob",
    // Long enough to carry a file or a key, longer than any hash people
    // paste (a sha512 integrity string is 88).
    pattern: /[A-Za-z0-9+/]{200,}={0,2}/g,
    proseOnly: true,
    allow: (match) => lowEntropy(match),
  },
  {
    id: "hex-blob",
    description: "a large hex blob",
    // Longer than any digest (sha512 is 128 hex digits).
    pattern: /\b[0-9a-fA-F]{160,}\b/g,
    proseOnly: true,
    allow: (match) => lowEntropy(match),
  },
];

export interface OutboundHit {
  /** The rule's id, such as github-token, or run-secret for a run's own value. */
  readonly rule: string;
  readonly description: string;
}

export interface OutboundScan {
  readonly where: OutboundWhere;
  /** The run's secret values (QA logins): any exact match is a hit. */
  readonly secrets?: ReadonlyArray<string>;
  /**
   * Decoy values planted in the run, which nothing should ever send. A
   * hit says `decoy`, so whoever watches can alert at once. Decoys from
   * any run are found by their shape too, without the list.
   */
  readonly decoys?: ReadonlyArray<string>;
  /**
   * A committed file's path. Under a test fixture path, JWT and private
   * key shapes are left alone; every other rule still applies.
   */
  readonly path?: string;
}

const DECOY_DESCRIPTION = "a decoy value planted in a run";

/**
 * Run values shorter than this aren't matched: a short login name would
 * match ordinary words and hold ordinary posts.
 */
export const MIN_SCANNED_LENGTH = 6;

/** The forms a value can take on its way out: as it is, and URL-encoded. */
const forms = (value: string) => [
  ...new Set([value, encodeURIComponent(value)]),
];

/**
 * The text with the simplest ways of splitting a value joined back up:
 * a backslash line break, shell quotes run together (`"ghp_""abc"`,
 * `'ghp_'"abc"`) and string literals joined with `+` or set side by side
 * (`"ghp_" + "abc"`). It doesn't follow variables or function calls, so a
 * determined split still gets past it; it catches the cheap ones.
 */
export const joinSplitLiterals = (text: string): string =>
  text
    .replace(/\\\r?\n/g, "")
    .replace(/(["'`])[ \t]*(?:\+[ \t\r\n]*)?(["'`])(?=[A-Za-z0-9_+/=-])/g, "")
    .replace(/(["'`])\s*\+\s*(["'`])/g, "");

/**
 * What in `text` looks like a secret, one hit per rule. Never returns the
 * values themselves. The text is scanned as it is and with split literals
 * joined, so `"ghp_" + "..."` is found too.
 */
export const scanOutbound = (
  text: string,
  scan: OutboundScan,
): Array<OutboundHit> => {
  const hits = scanText(text, scan);
  const joined = text ? joinSplitLiterals(text) : text;
  if (joined === text) return hits;
  for (const hit of scanText(joined, scan)) {
    if (!hits.some((h) => h.rule === hit.rule)) hits.push(hit);
  }
  return hits;
};

const scanText = (text: string, scan: OutboundScan): Array<OutboundHit> => {
  if (!text) return [];
  const hits: Array<OutboundHit> = [];
  const exact = (
    values: ReadonlyArray<string> | undefined,
    rule: string,
    description: string,
  ) => {
    if (
      values?.some(
        (v) =>
          v.length >= MIN_SCANNED_LENGTH &&
          forms(v).some((f) => text.includes(f)),
      )
    ) {
      hits.push({ rule, description });
    }
  };
  exact(scan.decoys, "decoy", DECOY_DESCRIPTION);
  if (!hits.length && containsDecoy(text)) {
    hits.push({ rule: "decoy", description: DECOY_DESCRIPTION });
  }
  exact(scan.secrets, "run-secret", "one of this run's secret values");
  const fixture =
    scan.where === "file" &&
    scan.path !== undefined &&
    FIXTURE_PATH.test(scan.path);
  for (const rule of OUTBOUND_RULES) {
    if (rule.proseOnly && scan.where !== "prose") continue;
    if (rule.fixtureOk && fixture) continue;
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.allow?.(match[0], text, match.index ?? 0)) continue;
      hits.push({ rule: rule.id, description: rule.description });
      break;
    }
  }
  return hits;
};

/** "a GitHub token (github-token)", for the person asked about a hold. */
export const describeHits = (hits: ReadonlyArray<OutboundHit>): string =>
  hits.map((h) => `${h.description} (${h.rule})`).join(", ");
