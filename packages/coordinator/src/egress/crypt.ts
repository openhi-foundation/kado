/* eslint-disable no-bitwise -- MD5-crypt is defined in bit operations. */
import { createHash } from "node:crypto";

const ITOA64 =
  "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const to64 = (value: number, length: number): string => {
  let out = "";
  let v = value;
  for (let i = 0; i < length; i++) {
    out += ITOA64[v & 0x3f];
    v >>>= 6;
  }
  return out;
};

/**
 * MD5-crypt (`$1$salt$hash`), which Squid's basic_ncsa_auth checks a
 * users file against. The passwords are long and random, so the hash only
 * keeps them out of the file Squid reads; it isn't what makes them hard to
 * guess.
 */
export const md5Crypt = (password: string, salt: string): string => {
  const magic = "$1$";
  const s = salt.slice(0, 8);
  const pw = Buffer.from(password, "utf8");
  const sb = Buffer.from(s, "utf8");
  const alt = createHash("md5").update(pw).update(sb).update(pw).digest();
  const ctx = createHash("md5").update(pw).update(magic).update(sb);
  for (let n = pw.length; n > 0; n -= 16) {
    ctx.update(alt.subarray(0, Math.min(16, n)));
  }
  for (let i = pw.length; i; i >>= 1) {
    ctx.update(i & 1 ? Buffer.from([0]) : pw.subarray(0, 1));
  }
  let final = ctx.digest();
  for (let i = 0; i < 1000; i++) {
    const round = createHash("md5");
    round.update(i & 1 ? pw : final);
    if (i % 3) round.update(sb);
    if (i % 7) round.update(pw);
    round.update(i & 1 ? final : pw);
    final = round.digest();
  }
  const f = final;
  const groups: Array<[number, number, number]> = [
    [0, 6, 12],
    [1, 7, 13],
    [2, 8, 14],
    [3, 9, 15],
    [4, 10, 5],
  ];
  let hash = "";
  for (const [a, b, c] of groups) {
    hash += to64((f[a] << 16) | (f[b] << 8) | f[c], 4);
  }
  hash += to64(f[11], 2);
  return `${magic}${s}$${hash}`;
};

/** A salt that stays the same for a pool, so an unchanged file renders the same. */
export const stableSalt = (seed: string): string => {
  const digest = createHash("sha256").update(seed).digest();
  let out = "";
  for (let i = 0; i < 8; i++) out += ITOA64[digest[i] & 0x3f];
  return out;
};
