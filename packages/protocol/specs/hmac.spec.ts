import { describe, expect, it } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { hmacSha256, sha256 } from "../src/hmac";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("sha256 and hmacSha256", () => {
  it("match node:crypto across lengths and key sizes", () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const text = "x".repeat(n);
      expect(Buffer.from(sha256(bytes(text)))).toEqual(
        createHash("sha256").update(text).digest(),
      );
      for (const k of [1, 32, 64, 65, 200]) {
        const key = "k".repeat(k);
        expect(Buffer.from(hmacSha256(bytes(key), bytes(text)))).toEqual(
          createHmac("sha256", key).update(text).digest(),
        );
      }
    }
  });
});
