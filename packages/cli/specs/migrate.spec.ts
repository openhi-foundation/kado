import { describe, expect, it } from "bun:test";
import { prepare, withAccountLogin } from "../src";

describe("moving an installation", () => {
  it("leaves delivered outbox records behind, so the stream doesn't send them again", () => {
    const task = { type: { S: "task" } };
    expect(prepare(task)).toBe(task);
    expect(prepare({ type: { S: "outbox" } })).toBeDefined();
    expect(
      prepare({ type: { S: "outbox" }, deliveredAt: { S: "2026-10-29" } }),
    ).toBeUndefined();
  });

  it("moves a pool's settings but not the old installation's AWS resources", () => {
    expect(
      prepare({
        type: { S: "pool" },
        poolId: { S: "mercury" },
        resources: { M: { roleArn: { S: "arn:aws:iam::1:role/old" } } },
      }),
    ).toEqual({
      type: { S: "pool" },
      poolId: { S: "mercury" },
      resources: { M: {} },
    });
  });

  it("writes the renamed account login into the GitHub secret", () => {
    const secret = JSON.stringify({ appId: 1, accountLogin: "old" });
    expect(JSON.parse(withAccountLogin(secret, "kado-bot"))).toEqual({
      appId: 1,
      accountLogin: "kado-bot",
    });
    expect(withAccountLogin(secret)).toBe(secret);
  });
});
