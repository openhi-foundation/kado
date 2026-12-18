import { describe, expect, it } from "bun:test";
import {
  builtInRole,
  CARD_STANDARD,
  AddNoteRequest,
  RepositorySettings,
  AssignmentKind,
  AssignmentSpec,
  ASSIGNMENT_STATES,
  canTransition,
  checkCompatibility,
  classifyOutcome,
  isTerminal,
  MAX_SCREENSHOTS,
  ReconcileRequest,
  redact,
  ResultRequest,
  SecretName,
  secretEnvName,
  SetSecretRequest,
  stateAfterLeaseExpiry,
  WritableNoteKind,
} from "../src";

describe("lifecycle", () => {
  it("never leaves a terminal state", () => {
    for (const from of ASSIGNMENT_STATES.filter(isTerminal)) {
      for (const to of ASSIGNMENT_STATES) {
        expect(canTransition(from, to)).toBe(false);
      }
    }
  });

  it("only requeues claims that never started", () => {
    expect(stateAfterLeaseExpiry("claimed")).toBe("queued");
    expect(stateAfterLeaseExpiry("running")).toBe("reconciliation_required");
    expect(stateAfterLeaseExpiry("waiting_for_input")).toBe(
      "reconciliation_required",
    );
    expect(stateAfterLeaseExpiry("queued")).toBeUndefined();
    expect(stateAfterLeaseExpiry("succeeded")).toBeUndefined();
  });

  it("does not let running work go straight back to the queue", () => {
    expect(canTransition("running", "queued")).toBe(false);
    expect(canTransition("reconciliation_required", "queued")).toBe(true);
  });
});

describe("classifyOutcome", () => {
  it("maps outcomes to states without validation notes", () => {
    expect(classifyOutcome({ kind: "changes", summary: "" })).toEqual({
      state: "succeeded",
      reason: "changes produced",
    });
    expect(classifyOutcome({ kind: "no_changes", summary: "" })).toEqual({
      state: "succeeded",
      reason: "no changes needed",
    });
  });

  it.each([
    ["agent_failed", "failed"],
    ["needs_permission", "failed"],
    ["refused", "failed"],
    ["canceled", "canceled"],
  ] as const)("maps %s to %s", (kind, state) => {
    expect(classifyOutcome({ kind, summary: "" }).state).toBe(state);
  });
});

describe("checkCompatibility", () => {
  it("accepts the current version", () => {
    expect(checkCompatibility(1)).toEqual({ compatible: true });
  });

  it("names which side to upgrade", () => {
    const old = checkCompatibility(0, { min: 1, max: 2 });
    const newer = checkCompatibility(3, { min: 1, max: 2 });
    expect(old.compatible).toBe(false);
    expect(!old.compatible && old.message).toContain("upgrade the worker");
    expect(!newer.compatible && newer.message).toContain(
      "upgrade the coordinator",
    );
    expect(checkCompatibility(undefined).compatible).toBe(false);
  });
});

describe("messages", () => {
  const result = {
    attemptId: "att_1",
    generation: 2,
    outcome: { kind: "no_changes", summary: "nothing to do" },
    provenance: {
      agent: "fake",
      workerId: "wrk_1",
      workerVersion: "0.0.0",
    },
  };

  it("accepts and drops validation results from an older worker", () => {
    const parsed = ResultRequest.parse({
      ...result,
      outcome: {
        kind: "changes",
        summary: "",
        validation: [{ command: "t", exitCode: 1 }],
        validationPolicy: "configured",
      },
    });
    expect(parsed.outcome).toEqual({ kind: "changes", summary: "" });
  });

  it("rejects malformed commit uploads", () => {
    expect(() =>
      ResultRequest.parse({
        ...result,
        commits: {
          baseSha: "abc",
          headSha: "def",
          branch: "b",
          bundleBase64: "x",
        },
      }),
    ).toThrow();
  });

  it("accepts a merge that changes no files, such as bringing the base in", () => {
    const sha = (c: string) => c.repeat(40);
    const parsed = ResultRequest.parse({
      ...result,
      outcome: { kind: "changes", summary: "merged main" },
      commits: {
        baseSha: sha("a"),
        headSha: sha("b"),
        branch: "kado/x",
        bundleBase64: "x",
        message: "Merge main",
        files: [],
        mergedFrom: [sha("c")],
      },
    });
    expect(parsed.commits?.mergedFrom).toEqual([sha("c")]);
  });

  it("lets reconcile carry a finished result without lease fields", () => {
    const { attemptId: _a, generation: _g, ...rest } = result;
    const parsed = ReconcileRequest.parse({ attemptId: "att_1", result: rest });
    expect(parsed.result?.outcome.kind).toBe("no_changes");
  });

  it("takes a QA run's screenshots, and results without them", () => {
    const shot = { name: "1-login.png", caption: "Signed in", ref: "s3://b/k" };
    expect(
      ResultRequest.parse({ ...result, screenshots: [shot] }).screenshots,
    ).toEqual([shot]);
    expect(ResultRequest.parse(result).screenshots).toBeUndefined();
    expect(() =>
      ResultRequest.parse({
        ...result,
        screenshots: Array.from({ length: MAX_SCREENSHOTS + 1 }, () => shot),
      }),
    ).toThrow();
    for (const name of ["shot.gif", "../x.png", "a b.png"]) {
      expect(() =>
        ResultRequest.parse({ ...result, screenshots: [{ ...shot, name }] }),
      ).toThrow();
    }
  });

  it("knows the qa kind, which older assignments simply lack", () => {
    expect(AssignmentKind.parse("qa")).toBe("qa");
    const spec = AssignmentSpec.parse({
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "t",
      instructions: "i",
      repository: "acme/app",
    });
    expect(spec.kind).toBeUndefined();
  });

  it("accepts an assignment with no repository, such as knowledge work", () => {
    const spec = AssignmentSpec.parse({
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "Summarize the notes",
      instructions: "Write the summary",
    });
    expect(spec.repository).toBeUndefined();
  });

  it("carries a QA plan that older workers, which don't know it, simply drop", () => {
    const sent = {
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "t",
      instructions: "i",
      repository: "acme/app",
      kind: "qa",
      qaPlan: { steps: ["Open it", "Search"], notes: "Default workspace" },
    };
    expect(AssignmentSpec.parse(sent).qaPlan).toEqual({
      steps: ["Open it", "Search"],
      notes: "Default workspace",
    });
    // A worker built before the field parses the same message.
    const older = AssignmentSpec.omit({ qaPlan: true });
    expect(older.parse(sent)).not.toHaveProperty("qaPlan");
    expect(older.parse(sent).kind).toBe("qa");
    expect(
      AssignmentSpec.parse({ ...sent, qaPlan: { notes: "x" } }).qaPlan,
    ).toEqual({ steps: [], notes: "x" });
  });
});

describe("secrets", () => {
  it("are named in lowercase with dashes", () => {
    expect(SecretName.safeParse("staging-admin").success).toBe(true);
    for (const bad of ["Staging", "a_b", "", "x".repeat(41), "a/b"]) {
      expect(SecretName.safeParse(bad).success).toBe(false);
    }
  });

  it("are set with at least one field", () => {
    expect(
      SetSecretRequest.safeParse({ fields: { username: "u" } }).success,
    ).toBe(true);
    expect(SetSecretRequest.safeParse({ fields: {} }).success).toBe(false);
    expect(
      SetSecretRequest.safeParse({ fields: { "Bad Field": "x" } }).success,
    ).toBe(false);
  });

  it("become environment variables in upper snake case", () => {
    expect(secretEnvName("staging-admin", "password")).toBe(
      "KADO_SECRET_STAGING_ADMIN_PASSWORD",
    );
  });

  it("are redacted from text, longest first, short values left alone", () => {
    expect(
      redact("user qa-bot pass hunter22 and hunter22x, id 42", [
        "hunter22",
        "hunter22x",
        "qa-bot",
        "42",
      ]),
    ).toBe("user [secret] pass [secret] and [secret], id 42");
  });

  it("can be testing notes, which operators write too", () => {
    expect(WritableNoteKind.parse("testing")).toBe("testing");
    expect(
      AddNoteRequest.parse({
        kind: "testing",
        subject: "staging",
        text: "https://staging.example.com, sign in with staging-admin",
      }).kind,
    ).toBe("testing");
  });
});

describe("repository preview setting", () => {
  it("accepts a start command or a way to find the preview", () => {
    expect(
      RepositorySettings.parse({
        preview: { start: { command: "bun dev", port: 3000 } },
      }).preview?.start?.env,
    ).toEqual({});
    expect(
      RepositorySettings.parse({ preview: { url: { check: "preview" } } })
        .preview?.url,
    ).toEqual({ check: "preview" });
    expect(
      RepositorySettings.parse({
        preview: { url: { template: "https://pr-{number}.dev.test" } },
      }).preview,
    ).toBeDefined();
  });

  it("is absent by default and refuses guesses", () => {
    expect(RepositorySettings.parse({}).preview).toBeUndefined();
    expect(RepositorySettings.safeParse({ preview: {} }).success).toBe(false);
    expect(
      RepositorySettings.safeParse({
        preview: { url: { template: "http://x/{nope}" } },
      }).success,
    ).toBe(false);
    expect(
      RepositorySettings.safeParse({
        preview: { start: { command: "x", port: 0 } },
      }).success,
    ).toBe(false);
  });
});

describe("built-in role instructions", () => {
  it("tell the PM how to file cards and the engineers to check done-when items", () => {
    const pm = builtInRole("pm")!.instructions;
    expect(pm).toContain("Search the open cards first");
    expect(pm).toContain("one PR");
    expect(pm).toContain("done-when");
    expect(pm).toContain(CARD_STANDARD);
    for (const heading of [
      "`feat:`",
      "Why",
      "What",
      "Done when",
      "Depends on",
    ]) {
      expect(CARD_STANDARD).toContain(heading);
    }
    expect(pm).toContain("check the draft against the card standard");
    expect(pm).toContain("Never file a vague card");
    expect(pm).toContain("filed by hand, tidy it");
    expect(pm).toContain("say in a comment what you changed");
    expect(pm).toContain(
      "Never close or re-scope a person's card without asking",
    );
    for (const name of ["jr-engineer", "sr-engineer"]) {
      const text = builtInRole(name)!.instructions;
      expect(text).toContain("every done-when item");
      expect(text).toContain("keep the PR as a draft");
    }
  });
});
