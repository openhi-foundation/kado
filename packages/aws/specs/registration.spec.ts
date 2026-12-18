import { describe, expect, test } from "bun:test";
import { defineAwsAdapter } from "../src/registration";

describe("defineAwsAdapter", () => {
  test("keeps the id and builds the adapter with its options", () => {
    const adapter = defineAwsAdapter({
      id: "example",
      create: (options: { region: string }) => ({ region: options.region }),
    });

    expect(adapter.id).toBe("example");
    expect(adapter.create({ region: "us-east-1" })).toEqual({
      region: "us-east-1",
    });
  });
});
