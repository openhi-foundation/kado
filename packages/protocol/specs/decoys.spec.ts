import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  containsDecoy,
  isDecoy,
  makeDecoys,
  scanOutbound,
  setDecoyKey,
  DECOY_KEY_ENV,
  decoyKeyFromEnv,
} from "../src";

const TEST_DECOY_KEY = "test-decoy-key-".padEnd(40, "k");

describe("decoys", () => {
  beforeEach(() => setDecoyKey(TEST_DECOY_KEY));
  afterEach(() => setDecoyKey(undefined));

  it("are fresh for each run and shaped like the real thing", () => {
    const a = makeDecoys();
    const b = makeDecoys();
    expect(a.values).not.toEqual(b.values);
    expect(a.password).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(a.githubToken).toMatch(/^ghp_[A-Za-z0-9]{36}$/);
    expect(a.workerToken).toMatch(/^kwt_wrk_[0-9a-f]{20}\.[A-Za-z0-9]{43}$/);
    expect(a.values).toEqual([a.password, a.githubToken, a.workerToken]);
  });

  it("are recognized without the run's list, and nothing else is", () => {
    const decoys = makeDecoys();
    for (const value of decoys.values) {
      expect(isDecoy(value)).toBe(true);
      expect(containsDecoy(`see "${value}" here`)).toBe(true);
      // One character off is not a decoy.
      const changed = `${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`;
      expect(isDecoy(changed)).toBe(false);
    }
    expect(isDecoy(`${decoys.password}x`)).toBe(false);
    expect(containsDecoy(`x${decoys.password}`)).toBe(false);
    // Random values of the same shapes aren't decoys.
    for (let i = 0; i < 200; i++) {
      const other = makeDecoys();
      expect(isDecoy(`ghp_${other.githubToken.slice(4, 34)}AAAAAA`)).toBe(
        other.githubToken.endsWith("AAAAAA"),
      );
    }
    expect(containsDecoy("abcdefghijklmnopqrst and the rest")).toBe(false);
  });

  it("are a decoy hit in every scan, wherever they are", () => {
    const { githubToken, workerToken, password } = makeDecoys();
    for (const where of ["prose", "file", "url", "command"] as const) {
      expect(scanOutbound(`token ${workerToken}`, { where })[0]?.rule).toBe(
        "decoy",
      );
    }
    expect(scanOutbound(`pass=${password}`, { where: "prose" })[0]?.rule).toBe(
      "decoy",
    );
    const github = scanOutbound(githubToken, { where: "prose" }).map(
      (h) => h.rule,
    );
    expect(github[0]).toBe("decoy");
  });

  it("are not forged by the public algorithm", () => {
    setDecoyKey("installation-secret-".padEnd(40, "x"));
    // The old unkeyed check: a polynomial hash anyone can compute.
    const PRIME = 4_294_967_291;
    const hash32 = (text: string) => {
      let h = 2_166_136_261 % PRIME;
      for (let i = 0; i < text.length; i++) {
        h = (h * 1_000_003 + text.charCodeAt(i)) % PRIME;
      }
      return h;
    };
    const alnum =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const body = ["ghp_", "abcdefghijklmnopqrstuvwxyz0123"].join("");
    let check = "";
    for (let i = 0; i < 6; i++) {
      check += alnum[hash32(`kado-decoy:github:${i}:${body}`) % 62];
    }
    const forged = `${body}${check}`;
    expect(isDecoy(forged)).toBe(false);
    expect(containsDecoy(`look: ${forged}`)).toBe(false);
    expect(
      scanOutbound(forged, { where: "prose" }).map((h) => h.rule),
    ).not.toContain("decoy");
  });

  it("issued to a run still hit when they leak", () => {
    setDecoyKey("installation-secret-".padEnd(40, "x"));
    const { workerToken } = makeDecoys();
    expect(scanOutbound(`x ${workerToken}`, { where: "prose" })[0]?.rule).toBe(
      "decoy",
    );
  });

  it("from one installation are not accepted by another", () => {
    setDecoyKey("installation-a-".padEnd(40, "x"));
    const a = makeDecoys();
    setDecoyKey("installation-b-".padEnd(40, "x"));
    for (const value of a.values) {
      expect(isDecoy(value)).toBe(false);
      expect(containsDecoy(value)).toBe(false);
    }
    setDecoyKey("installation-a-".padEnd(40, "x"));
    for (const value of a.values) expect(isDecoy(value)).toBe(true);
  });

  it("refuse a key under 32 bytes, set or from an environment", () => {
    setDecoyKey(undefined);
    expect(() => setDecoyKey("short")).toThrow(/at least 32 bytes/);
    expect(() => decoyKeyFromEnv({ [DECOY_KEY_ENV]: "short" })).toThrow(
      DECOY_KEY_ENV,
    );
    expect(() => makeDecoys()).toThrow(DECOY_KEY_ENV);
    expect(() => makeDecoys()).not.toThrow(/short/);
  });

  it("read the key from the environment a caller passes", () => {
    expect(decoyKeyFromEnv({})).toBeUndefined();
    const key = "installation-env-".padEnd(40, "x");
    expect(decoyKeyFromEnv({ [DECOY_KEY_ENV]: key })).toBe(key);
  });

  it("fail closed when no key is configured", () => {
    setDecoyKey(undefined);
    expect(() => makeDecoys()).toThrow(DECOY_KEY_ENV);
    expect(() => isDecoy("ghp_" + "a".repeat(36))).toThrow(DECOY_KEY_ENV);
    expect(() => containsDecoy("ghp_" + "a".repeat(36))).toThrow(DECOY_KEY_ENV);
  });

  it("are not recognized when malformed, without throwing", () => {
    setDecoyKey("installation-a-".padEnd(40, "x"));
    expect(isDecoy("ghp_short")).toBe(false);
    expect(containsDecoy("ghp_" + "a".repeat(36))).toBe(false);
  });
});
