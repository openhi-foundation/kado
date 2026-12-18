import { describe, expect, it } from "bun:test";
import {
  addressing,
  handleTurn,
  type CoreDeps,
} from "../src/conversation/core";
import type { ConversationTurn, SurfaceName } from "../src/conversation/turn";

const surfaces: Array<SurfaceName> = ["github", "slack", "teams"];

const turn = (
  surface: SurfaceName,
  over: Partial<ConversationTurn> = {},
): ConversationTurn => ({
  surface,
  conversation: `${surface}:c1`,
  sender: { login: "sam", member: true },
  text: "",
  mentionsKado: true,
  direct: false,
  followed: false,
  ...over,
});

const deps = () => {
  const calls: Array<string> = [];
  const d: CoreDeps = {
    proposals: {
      apply: async (id) => {
        calls.push(`apply:${id}`);
        return id === "gone"
          ? undefined
          : id === "nope"
            ? { result: "Not done: you can't write here." }
            : { result: `Applied ${id}.` };
      },
      discard: async (id) => {
        calls.push(`discard:${id}`);
        return id !== "gone";
      },
    },
    decisions: {
      pending: async () => ["yes", "needs-work"],
      decide: async (outcome, feedback, key) => {
        calls.push(`decide:${key ?? ""}:${outcome}:${feedback ?? ""}`);
        return { outcome: "recorded" };
      },
    },
    control: {
      cancel: async () => {
        calls.push("cancel");
        return "stopped";
      },
    },
  };
  return { d, calls };
};

describe.each(surfaces)("conversation core on %s", (surface) => {
  it("reads addressing the same way", () => {
    expect(addressing(turn(surface))).toBe("kado");
    expect(
      addressing(turn(surface, { mentionsKado: false, direct: true })),
    ).toBe("kado");
    expect(
      addressing(turn(surface, { mentionsKado: false, followed: true })),
    ).toBe("maybe");
    expect(addressing(turn(surface, { mentionsKado: false }))).toBe("none");
  });

  it("applies and rejects plan approvals", async () => {
    const { d, calls } = deps();
    expect(
      await handleTurn(
        turn(surface, { action: { kind: "approve", id: "p1" } }),
        d,
      ),
    ).toEqual({ kind: "applied", text: "Applied p1." });
    expect(
      (
        await handleTurn(
          turn(surface, { action: { kind: "reject", id: "p1" } }),
          d,
        )
      ).kind,
    ).toBe("rejected");
    expect(
      (
        await handleTurn(
          turn(surface, { action: { kind: "approve", id: "gone" } }),
          d,
        )
      ).kind,
    ).toBe("refused");
    expect(calls).toEqual(["apply:p1", "discard:p1", "apply:gone"]);
  });

  it("records option picks and spoken workflow outcomes", async () => {
    const { d, calls } = deps();
    const pick = await handleTurn(
      turn(surface, { action: { kind: "pick", key: "run-1", option: "yes" } }),
      d,
    );
    expect(pick.kind).toBe("decided");
    const said = await handleTurn(
      turn(surface, { text: "needs-work: tests" }),
      d,
    );
    expect(said.kind).toBe("decided");
    expect(calls).toEqual(["decide:run-1:yes:", "decide::needs-work:tests"]);
  });

  it("stops work on a run-control command", async () => {
    const { d, calls } = deps();
    for (const text of ["cancel", "Stop that.", "stop the work"]) {
      expect(await handleTurn(turn(surface, { text }), d)).toEqual({
        kind: "canceled",
        text: "Stopping.",
      });
    }
    expect(calls).toEqual(["cancel", "cancel", "cancel"]);
  });

  it("tells a stop with nothing running from one that stopped", async () => {
    const { d } = deps();
    const idle: CoreDeps = { control: { cancel: async () => "nothing" } };
    expect(await handleTurn(turn(surface, { text: "stop" }), idle)).toEqual({
      kind: "refused",
      text: "Nothing of mine is running here.",
    });
    expect((await handleTurn(turn(surface, { text: "stop" }), d)).kind).toBe(
      "canceled",
    );
  });

  it("says a person the step doesn't allow is not one of its deciders", async () => {
    const d: CoreDeps = {
      decisions: {
        pending: async () => ["yes"],
        decide: async () => ({ outcome: "forbidden" }),
      },
    };
    const r = await handleTurn(turn(surface, { text: "yes" }), d);
    expect(r.kind).toBe("refused");
    expect("text" in r && r.text).not.toContain("Only members");
  });

  it("leaves everything else to the conversation, and non-members out", async () => {
    const { d, calls } = deps();
    expect(
      (await handleTurn(turn(surface, { text: "fix the bug" }), d)).kind,
    ).toBe("conversation");
    const outsider = { login: "eve", member: false };
    expect(
      (await handleTurn(turn(surface, { text: "cancel", sender: outsider }), d))
        .kind,
    ).toBe("ignored");
    expect(
      (await handleTurn(turn(surface, { text: "yes", sender: outsider }), d))
        .kind,
    ).toBe("ignored");
    expect(
      (
        await handleTurn(
          turn(surface, {
            sender: outsider,
            action: { kind: "approve", id: "p1" },
          }),
          d,
        )
      ).kind,
    ).toBe("ignored");
    expect(
      (
        await handleTurn(
          turn(surface, { mentionsKado: false, text: "cancel" }),
          d,
        )
      ).kind,
    ).toBe("ignored");
    expect(calls).toEqual([]);
  });

  it("does nothing for a non-member's stop or spoken outcome", async () => {
    const { d, calls } = deps();
    const stranger = { login: "eve", member: false };
    for (const text of ["stop", "needs-work: x"]) {
      expect(
        (await handleTurn(turn(surface, { text, sender: stranger }), d)).kind,
      ).toBe("ignored");
    }
    expect(calls).toEqual([]);
  });

  it("a refused proposal is a refusal, not applied", async () => {
    const { d } = deps();
    const r = await handleTurn(
      turn(surface, { action: { kind: "approve", id: "nope" } }),
      d,
    );
    expect(r).toEqual({
      kind: "refused",
      text: "Not done: you can't write here.",
    });
  });
});
