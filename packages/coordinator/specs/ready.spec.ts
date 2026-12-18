import { describe, expect, it } from "bun:test";
import { ensureReadyForReview } from "../src/github/pulls";
import { phaseLine, type Evaluation } from "../src/github/validation";

const readyChecks: Evaluation = {
  phase: "ready_checks",
  failed: [],
  waiting: ["preview"],
};

describe("ensureReadyForReview", () => {
  it("logs and surfaces a mutation error instead of claiming the PR is ready", async () => {
    const logged: Array<Record<string, unknown>> = [];
    let mutations = 0;
    let reads = 0;
    const result = await ensureReadyForReview({
      markReady: async () => {
        mutations++;
        throw new Error("GraphQL is down");
      },
      readIsDraft: async () => {
        reads++;
        return true;
      },
      log: (entry) => logged.push(entry),
    });
    expect(result.ready).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.error).toContain("GraphQL is down");
    expect(mutations).toBe(2);
    expect(reads).toBe(2);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      msg: "kado.pull_ready_failed",
      retried: true,
    });
    expect(String(logged[0].error)).toContain("GraphQL is down");
  });

  it("retries once when the mutation appears to succeed but the re-read says draft", async () => {
    let mutations = 0;
    let reads = 0;
    const logged: Array<Record<string, unknown>> = [];
    const result = await ensureReadyForReview({
      markReady: async () => {
        mutations++;
      },
      readIsDraft: async () => {
        reads++;
        return true;
      },
      log: (entry) => logged.push(entry),
    });
    expect(mutations).toBe(2);
    expect(reads).toBe(2);
    expect(result.ready).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.error).toContain("after two attempts");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      msg: "kado.pull_ready_failed",
      retried: true,
    });
  });

  it("reports ready only after the re-read shows isDraft false", async () => {
    let mutations = 0;
    let reads = 0;
    const result = await ensureReadyForReview({
      markReady: async () => {
        mutations++;
      },
      readIsDraft: async () => {
        reads++;
        return reads === 1;
      },
    });
    expect(mutations).toBe(2);
    expect(reads).toBe(2);
    expect(result).toMatchObject({ ready: true, attempts: 2 });
  });

  it("does not retry when the first re-read confirms it left draft", async () => {
    let mutations = 0;
    const result = await ensureReadyForReview({
      markReady: async () => {
        mutations++;
      },
      readIsDraft: async () => false,
    });
    expect(mutations).toBe(1);
    expect(result).toMatchObject({ ready: true, attempts: 1 });
  });

  it("retries once when the re-read fails, then surfaces the failure", async () => {
    let mutations = 0;
    let reads = 0;
    const result = await ensureReadyForReview({
      markReady: async () => {
        mutations++;
      },
      readIsDraft: async () => {
        reads++;
        throw new Error("read timed out");
      },
    });
    expect(result.ready).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.error).toContain("read timed out");
    expect(mutations).toBe(2);
    expect(reads).toBe(2);
  });

  it("reports ready when a failed first re-read is followed by a clear one", async () => {
    let reads = 0;
    const result = await ensureReadyForReview({
      markReady: async () => undefined,
      readIsDraft: async () => {
        reads++;
        if (reads === 1) throw new Error("read timed out");
        return false;
      },
    });
    expect(result).toMatchObject({ ready: true, attempts: 2 });
    expect(reads).toBe(2);
  });
});

describe("phaseLine with GitHub's live draft state", () => {
  it("does not say out of draft, or wait on preview checks, while it is a draft", () => {
    const line = phaseLine(5, "a".repeat(40), readyChecks, {
      isDraft: true,
    });
    expect(line).not.toContain("out of draft");
    expect(line).toContain("still a draft");
    expect(line).not.toContain("waiting for `preview`");
  });

  it("says out of draft only after GitHub says the PR is not a draft", () => {
    const line = phaseLine(5, "a".repeat(40), readyChecks, {
      isDraft: false,
    });
    expect(line).toContain("out of draft");
    expect(line).toContain("waiting for `preview`");
  });

  it("defaults to draft wording when no live state was read", () => {
    expect(phaseLine(5, undefined, readyChecks)).not.toContain("out of draft");
  });

  it("surfaces the ready-for-review error in the status line", () => {
    const line = phaseLine(5, undefined, readyChecks, {
      isDraft: true,
      error: "The ready-for-review call failed: GraphQL is down",
    });
    expect(line).toContain("still a draft");
    expect(line).toContain("GraphQL is down");
  });

  it("keeps a multiline API error to one short line in the status", () => {
    const detail = "x".repeat(260);
    const line = phaseLine(5, undefined, readyChecks, {
      isDraft: true,
      error: `The ready-for-review call failed: ${detail}\n - extra GraphQL detail`,
    });
    expect(line).not.toContain("\n");
    expect(line).not.toContain("extra GraphQL detail");
    expect(line.endsWith("...")).toBe(true);
    const shown = line.slice(line.indexOf("The ready-for-review"));
    expect(shown).toHaveLength(200);
    expect(shown.startsWith("The ready-for-review call failed: xxx")).toBe(
      true,
    );
  });

  it("does not call a validated PR ready for review while GitHub says draft", () => {
    const validated: Evaluation = {
      phase: "validated",
      failed: [],
      waiting: [],
    };
    const line = phaseLine(5, "a".repeat(40), validated, { isDraft: true });
    expect(line).toContain("still a draft");
    expect(line).not.toContain("Ready for review");
  });
});
