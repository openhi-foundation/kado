import { describe, expect, it } from "bun:test";
import { rejectPlaceholderSecrets } from "../src/placeholder-secrets";

describe("placeholder secrets", () => {
  it("fails startup when a secret is replace-me", () => {
    expect(() =>
      rejectPlaceholderSecrets({
        KADO_SECRET_OPERATOR_TOKEN: "replace-me",
        KADO_SECRET_DECOY_KEY: "x".repeat(64),
      }),
    ).toThrow(/KADO_SECRET_OPERATOR_TOKEN/);
  });

  it("allows real secrets and unrelated variables", () => {
    expect(() =>
      rejectPlaceholderSecrets({
        KADO_SECRET_OPERATOR_TOKEN: "x".repeat(64),
        OTHER: "replace-me",
      }),
    ).not.toThrow();
  });
});

describe("GCP startup", () => {
  it("fails before building anything when a secret is the placeholder", async () => {
    const { startGcp } = await import("../src/gcp-startup");
    await expect(
      startGcp({
        KADO_ARTIFACT_BUCKET: "b",
        KADO_SECRET_OPERATOR_TOKEN: "replace-me",
      }),
    ).rejects.toThrow("refusing to start");
  });
});
