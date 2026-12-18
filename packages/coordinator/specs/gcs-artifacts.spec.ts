import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { GcsArtifactStore, iamSigner, signGcsUrl } from "../src/gcs-artifacts";

const signer = {
  email: "coord@proj.iam.gserviceaccount.com",
  sign: async (data: string) => `sig${data.split("\n").length}`,
};

describe("GCS V4 signed URLs", () => {
  it("signs one object, for one method, with an expiry", async () => {
    const url = new URL(
      await signGcsUrl({
        bucket: "b",
        key: "uploads/asg 1/file.json",
        method: "PUT",
        seconds: 300,
        signer,
        now: new Date("2026-12-11T10:20:30.123Z"),
      }),
    );
    expect(url.host).toBe("storage.googleapis.com");
    expect(url.pathname).toBe("/b/uploads/asg%201/file.json");
    expect(url.searchParams.get("X-Goog-Algorithm")).toBe("GOOG4-RSA-SHA256");
    expect(url.searchParams.get("X-Goog-Date")).toBe("20261211T102030Z");
    expect(url.searchParams.get("X-Goog-Expires")).toBe("300");
    expect(url.searchParams.get("X-Goog-Credential")).toBe(
      "coord@proj.iam.gserviceaccount.com/20261211/auto/storage/goog4_request",
    );
    expect(url.searchParams.get("X-Goog-Signature")).toBe("sig4");
  });

  it("presigns a gs:// ref under the bucket", async () => {
    const store = new GcsArtifactStore("b", signer);
    const { ref, url } = await store.presign("downloads/a/x", "GET", 60);
    expect(ref).toBe("gs://b/downloads/a/x");
    expect(url).toContain("https://storage.googleapis.com/b/downloads/a/x?");
    expect(store.uploadPrefix("asg_1")).toBe("gs://b/uploads/asg_1/");
    await expect(store.get("gs://other/x")).rejects.toThrow(
      "not in this bucket",
    );
  });

  it("refuses keys outside an assignment's prefix", async () => {
    const store = new GcsArtifactStore("b", signer);
    for (const key of [
      "other/asg_1/x",
      "uploads/x",
      "uploads/asg_1/../asg_2/x",
      "uploads/asg_1/a/b",
      "/uploads/asg_1/x",
    ]) {
      await expect(store.presign(key, "PUT", 60)).rejects.toThrow(
        "outside an assignment prefix",
      );
    }
  });

  it("rejects an expiry outside 1..604800 seconds", async () => {
    const store = new GcsArtifactStore("b", signer);
    for (const seconds of [0, -1, 604801, 1.5]) {
      await expect(
        store.presign("uploads/asg_1/x", "PUT", seconds),
      ).rejects.toThrow("expiry must be");
    }
    await store.presign("uploads/asg_1/x", "PUT", 604800);
  });

  it("signs the canonical request GCS documents", async () => {
    let toSign = "";
    const url = await signGcsUrl({
      bucket: "b",
      key: "uploads/asg_1/f.json",
      method: "PUT",
      seconds: 60,
      now: new Date("2026-12-11T10:20:30Z"),
      signer: {
        email: "c@p.iam.gserviceaccount.com",
        sign: async (data) => ((toSign = data), "ab"),
      },
    });
    const canonical = [
      "PUT",
      "/b/uploads/asg_1/f.json",
      "X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=c%40p.iam.gserviceaccount.com%2F20261211%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20261211T102030Z&X-Goog-Expires=60&X-Goog-SignedHeaders=host",
      "host:storage.googleapis.com\n",
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    expect(toSign).toBe(
      [
        "GOOG4-RSA-SHA256",
        "20261211T102030Z",
        "20261211/auto/storage/goog4_request",
        createHash("sha256").update(canonical).digest("hex"),
      ].join("\n"),
    );
    expect(url).toBe(
      `https://storage.googleapis.com/b/uploads/asg_1/f.json?${canonical.split("\n")[2]}&X-Goog-Signature=ab`,
    );
  });

  it("turns a base64 signBlob response into a hex signature", async () => {
    const bytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01]);
    const calls: string[] = [];
    const fetcher = (async (input: string) => {
      calls.push(String(input));
      if (String(input).includes("metadata.google.internal")) {
        return new Response("c@p.iam.gserviceaccount.com");
      }
      return Response.json({ signedBlob: bytes.toString("base64") });
    }) as unknown as typeof fetch;
    const real = await iamSigner(fetcher, async () => "tok");
    const url = await signGcsUrl({
      bucket: "b",
      key: "uploads/asg_1/f.json",
      method: "GET",
      seconds: 60,
      signer: real,
    });
    expect(url.endsWith("&X-Goog-Signature=deadbeef01")).toBe(true);
  });
});
