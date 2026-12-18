/* eslint-disable no-bitwise -- SHA-512-crypt is defined in bit operations. */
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

/** The byte triples SHA-512-crypt packs into its output, in order. */
const SHA512_GROUPS: ReadonlyArray<readonly [number, number, number]> = [
  [0, 21, 42],
  [22, 43, 1],
  [44, 2, 23],
  [3, 24, 45],
  [25, 46, 4],
  [47, 5, 26],
  [6, 27, 48],
  [28, 49, 7],
  [50, 8, 29],
  [9, 30, 51],
  [31, 52, 10],
  [53, 11, 32],
  [12, 33, 54],
  [34, 55, 13],
  [56, 14, 35],
  [15, 36, 57],
  [37, 58, 16],
  [59, 17, 38],
  [18, 39, 60],
  [40, 61, 19],
  [62, 20, 41],
];

const repeat = (block: Buffer, length: number): Buffer => {
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) out[i] = block[i % block.length];
  return out;
};

const sha512 = (...parts: Array<Buffer>): Buffer => {
  const hash = createHash("sha512");
  for (const part of parts) hash.update(part);
  return hash.digest();
};

/**
 * SHA-512-crypt (`$6$salt$hash`, 5000 rounds), which Squid's
 * basic_ncsa_auth checks a users file against through the system crypt(3).
 * The passwords are long and random, so the hash only keeps them out of the
 * file Squid reads; it isn't what makes them hard to guess.
 */
export const sha512Crypt = (password: string, salt: string): string => {
  const magic = "$6$";
  const s = salt.slice(0, 16);
  const pw = Buffer.from(password, "utf8");
  const sb = Buffer.from(s, "utf8");
  const alt = sha512(pw, sb, pw);
  const ctx = createHash("sha512").update(pw).update(sb);
  for (let n = pw.length; n > 0; n -= 64) {
    ctx.update(alt.subarray(0, Math.min(64, n)));
  }
  for (let i = pw.length; i > 0; i >>= 1) {
    ctx.update(i & 1 ? alt : pw);
  }
  let final = ctx.digest();
  const p = repeat(
    sha512(...Array.from({ length: pw.length }, () => pw)),
    pw.length,
  );
  const ss = repeat(
    sha512(...Array.from({ length: 16 + final[0] }, () => sb)),
    sb.length,
  );
  for (let i = 0; i < 5000; i++) {
    const round = createHash("sha512");
    round.update(i & 1 ? p : final);
    if (i % 3) round.update(ss);
    if (i % 7) round.update(p);
    round.update(i & 1 ? final : p);
    final = round.digest();
  }
  let hash = "";
  for (const [a, b, c] of SHA512_GROUPS) {
    hash += to64((final[a] << 16) | (final[b] << 8) | final[c], 4);
  }
  hash += to64(final[63], 2);
  return `${magic}${s}$${hash}`;
};

/** A salt that stays the same for a pool, so an unchanged file renders the same. */
export const stableSalt = (seed: string): string => {
  const digest = createHash("sha256").update(seed).digest();
  let out = "";
  for (let i = 0; i < 8; i++) out += ITOA64[digest[i] & 0x3f];
  return out;
};
