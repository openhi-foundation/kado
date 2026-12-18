import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardSettings,
  OrgSettings,
  PoolSettings,
  RepositorySettings,
} from "@kado/protocol";
import type { BaseCiPolicy } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  baseCiMarker,
  Coordinator,
  CoordinatorError,
  createDocumentClient,
  createTable,
  detectBaseCiBreakages,
  diffOf,
  failingCheckRunsOf,
  FileArtifactStore,
  formatBaseCiIssueBody,
  formatBaseCiIssueTitle,
  formatBaseCiSlackNotice,
  GitHubApp,
  GitHubBoards,
  GitHubError,
  GitHubIntegration,
  GitHubLead,
  GitHubPullRequests,
  groupBaseCiBreakages,
  hasBaseCiMarker,
  Lead,
  LeadSweep,
  LOCAL_AWS_CONFIG,
  MAX_LEAD_RESTARTS,
  resolveBaseCiPolicy,
  skippedNote,
  skipOfError,
  STALL_CARD_AT,
  startDynamoDbLocal,
  TOTAL_DIFF_CAP,
  verdictOf,
} from "../src";
import type {
  AddAssignmentInput,
  AssignmentRecord,
  AttemptRecord,
  ChatModel,
  DynamoDbLocal,
  PullRequestRecord,
  TaskRecord,
} from "../src";
import { runLeadSweep } from "../src/lambda/recovery";

/** A model that says what it's told to, and the prompts it saw. */
const scripted = (replies: Array<unknown>) => {
  const seen: Array<{ system: string; user: string }> = [];
  const model: ChatModel = {
    modelId: "us.anthropic.claude-opus-5-5",
    converse: async (args) => {
      seen.push({
        system: args.system,
        user: JSON.stringify(args.messages[0].content),
      });
      const next = replies.shift();
      const text = z.string().safeParse(next);
      return {
        message: {
          role: "assistant",
          content: [{ text: text.success ? text.data : JSON.stringify(next) }],
        },
        stopReason: "end_turn",
        usage: { inputTokens: 1000, outputTokens: 100 },
      };
    },
  };
  return { model, seen };
};

const setup = (
  replies: Array<unknown>,
  spend: { near?: boolean; over?: boolean } = {},
  options: { noModel?: boolean; model?: ChatModel } = {},
) => {
  const { model, seen } = scripted(replies);
  const counted: Array<number> = [];
  const published: Array<Record<string, unknown>> = [];
  const stalls = new Map<string, number>();
  const cards: Array<{ title: string; body: string }> = [];
  const claimed = new Set<string>();
  const slept: Array<number> = [];
  const lead = new Lead({
    coordinator: {
      leadSpend: async () => ({ near: false, over: false, ...spend }),
      countLeadCall: async (_org, usage) => {
        counted.push(usage.costUsd ?? 0);
      },
      countLeadStall: async (_owner, kind) => {
        stalls.set(kind, (stalls.get(kind) ?? 0) + 1);
        return stalls.get(kind)!;
      },
      claimEvent: async (kind, id) => {
        if (claimed.has(`${kind}:${id}`)) {
          return false;
        }
        claimed.add(`${kind}:${id}`);
        return true;
      },
    },
    memory: {
      publish: async (...[owner, repository, note, ref]) => {
        published.push({ owner, repository, ...note, ref });
        return true;
      },
      render: async () => "Decision `branch-names`: use feat/ prefixes",
    },
    model: async () => (options.noModel ? undefined : (options.model ?? model)),
    instructions: async () => "You are the Lead.",
    fileCard: async ({ title, body }) => {
      cards.push({ title, body });
      return "https://github.com/acme/app/issues/9";
    },
    log: () => undefined,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { lead, seen, slept, counted, published, cards };
};

const stop = {
  owner: "acme",
  repository: "acme/app",
  taskId: "tsk_1",
  assignmentId: "asg_1",
  kind: "question" as const,
  question: "Which prefix do branches use?",
  card: "Add a flag",
  thread: "",
};

describe("the Lead answering a question or a stop", () => {
  it("answers from what is known, records the decision and counts its spend", async () => {
    const { lead, seen, counted, published } = setup([
      {
        decision: "answer",
        answer: "Use feat/ prefixes.",
        record: "Branches use feat/ prefixes",
      },
    ]);
    const result = await lead.decide({
      ...stop,
      link: "https://github.com/acme/app/issues/3",
    });
    expect(result).toEqual({
      outcome: "answered",
      answer: "Use feat/ prefixes.",
      decision: "Branches use feat/ prefixes",
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      owner: "acme",
      repository: "acme/app",
      kind: "decision",
      text: "Branches use feat/ prefixes",
      said: "https://github.com/acme/app/issues/3",
      ref: "lead:asg_1:question",
    });
    // The role's instructions and memory were what it read.
    expect(seen[0].system).toContain("You are the Lead.");
    expect(seen[0].user).toContain("feat/ prefixes");
    expect(counted).toHaveLength(1);
  });

  it("escalates what needs a person, with options for taste", async () => {
    const { lead, published } = setup([
      {
        decision: "escalate",
        reason: "Naming is a taste call.",
        options: ["Option A: flag", "Option B: toggle"],
        recommendation: "A, it matches the others",
      },
    ]);
    expect(await lead.decide(stop)).toEqual({
      outcome: "escalate",
      reason: "Naming is a taste call.",
      options: ["Option A: flag", "Option B: toggle"],
      recommendation: "A, it matches the others",
    });
    expect(published).toHaveLength(0);
  });

  it("never invents an answer: an answer with no text escalates", async () => {
    const { lead } = setup([{ decision: "answer", answer: "" }]);
    expect((await lead.decide(stop)).outcome).toBe("escalate");
  });

  it("leaves a planted-instruction stop and a repeated stop alone, without calling the model", async () => {
    const { lead, seen } = setup([]);
    expect(
      await lead.decide({ ...stop, kind: "guard_stop", rule: "decoy" }),
    ).toEqual({ outcome: "skipped", why: "decoy" });
    expect(
      await lead.decide({
        ...stop,
        kind: "guard_stop",
        rule: "egress",
        repeat: true,
      }),
    ).toEqual({ outcome: "skipped", why: "repeat" });
    expect(seen).toHaveLength(0);
  });

  it("does nothing once it has used its share, and still answers when near it", async () => {
    const over = setup([], { over: true });
    expect(await over.lead.decide(stop)).toEqual({
      outcome: "skipped",
      why: "budget",
    });
    const near = setup([{ decision: "answer", answer: "ok", record: "ok" }], {
      near: true,
    });
    expect((await near.lead.decide(stop)).outcome).toBe("answered");
    expect(await setup([], {}, { noModel: true }).lead.decide(stop)).toEqual({
      outcome: "skipped",
      why: "no_model",
    });
  });

  it("an unreadable reply is skipped, never an answer", async () => {
    const { lead } = setup(["not json"]);
    expect(await lead.decide(stop)).toEqual({
      outcome: "skipped",
      why: "error",
    });
  });
});

const failing = (
  failures: number,
  verdict: unknown,
  errorName = "ThrottlingException",
) => {
  let calls = 0;
  const model: ChatModel = {
    modelId: "us.anthropic.claude-opus-5-5",
    converse: async () => {
      calls++;
      if (calls <= failures) {
        throw Object.assign(new Error("slow down"), { name: errorName });
      }
      return {
        message: {
          role: "assistant",
          content: [{ text: JSON.stringify(verdict) }],
        },
        stopReason: "end_turn",
      };
    },
  };
  const { lead, slept } = setup([], {}, { model });
  return { lead, calls: () => calls, slept };
};

const checklist = (overrides: Record<string, boolean> = {}) =>
  Object.fromEntries(
    [
      "requirements",
      "threads",
      "ci",
      "conflicts",
      "description",
      "adversarial",
    ].map((k) => [k, { ok: overrides[k] ?? true, detail: `${k} checked` }]),
  );

describe("the Lead reading a PR", () => {
  const pull = {
    owner: "acme",
    repository: "acme/app",
    number: 5,
    sha: "a".repeat(40),
    title: "Add a flag",
    description: "Adds it",
    diff: "+x",
    threads: "",
    checks: "build: pass",
    facts: { ci: true, conflicts: false },
  };

  it("is ready only when every item of the checklist is met", async () => {
    const ready = await setup([
      { checklist: checklist(), findings: [], note: "Read the diff." },
    ]).lead.review(pull);
    expect(ready.state).toBe("ready");
    expect(ready.state === "ready" && ready.note).toContain("Read the diff.");

    const open = await setup([
      {
        checklist: checklist({ adversarial: false }),
        findings: ["The new route skips the auth check."],
        note: "Found one.",
      },
    ]).lead.review(pull);
    expect(open).toMatchObject({
      state: "findings",
      findings: ["The new route skips the auth check."],
    });
  });

  it("can't be talked past what code knows: red CI or a conflict is never ready", () => {
    const all = { checklist: checklist(), findings: [], note: "ok" };
    expect(
      verdictOf(all, { facts: { ci: false, conflicts: false } }).state,
    ).toBe("findings");
    expect(verdictOf(all, { facts: { ci: true, conflicts: true } }).state).toBe(
      "findings",
    );
    // An item the model never reported on is open.
    expect(
      verdictOf(
        { checklist: { requirements: { ok: true } }, findings: [] },
        { facts: { ci: true, conflicts: false } },
      ).state,
    ).toBe("findings");
  });

  it("hands what only a person can decide to a person, with the note", () => {
    const verdict = verdictOf(
      {
        checklist: checklist(),
        findings: [],
        escalate: "Ship behind a flag?",
        note: "ok",
      },
      { facts: { ci: true, conflicts: false } },
    );
    expect(verdict.state).toBe("ready");
    expect(verdict.state === "ready" && verdict.note).toContain(
      "Ship behind a flag?",
    );
    expect(
      verdictOf(
        {
          checklist: checklist({ requirements: false }),
          findings: [],
          escalate: "Which one?",
        },
        { facts: { ci: true, conflicts: false } },
      ).state,
    ).toBe("escalate");
  });

  it("never lets red CI or a conflict through as a question for a person", () => {
    const ask = { checklist: checklist(), findings: [], escalate: "Flag?" };
    expect(
      verdictOf(ask, { facts: { ci: false, conflicts: false } }).state,
    ).toBe("findings");
    expect(verdictOf(ask, { facts: { ci: true, conflicts: true } }).state).toBe(
      "findings",
    );
  });

  it("reads a verdict with prose before and after the JSON", async () => {
    const verdict = {
      checklist: checklist(),
      findings: [],
      note: "Read {the} diff.",
    };
    const result = await setup([
      `Here is my review {not json}:\n${JSON.stringify(verdict)}\nHope that helps! {done}`,
    ]).lead.review(pull);
    expect(result.state).toBe("ready");
    expect(result.state === "ready" && result.note).toContain(
      "Read {the} diff.",
    );
  });

  it("reads JSON after an unmatched brace in the prose before it", async () => {
    const verdict = { checklist: checklist(), findings: [], note: "Read it." };
    const result = await setup([
      `see {note:\n${JSON.stringify(verdict)}`,
    ]).lead.review(pull);
    expect(result.state).toBe("ready");
  });

  it("reads JSON after an unmatched quote inside prose braces", async () => {
    const verdict = { checklist: checklist(), findings: [], note: "Read it." };
    const result = await setup([
      `{ the "quote\n${JSON.stringify(verdict)}\nthanks`,
    ]).lead.review(pull);
    expect(result.state).toBe("ready");
  });

  it("says why a reply it can't parse was skipped", async () => {
    const result = await setup(["no json here", "still none"]).lead.review(
      pull,
    );
    expect(result).toMatchObject({ state: "skipped", why: "invalid_reply" });
    expect(result.state === "skipped" && result.reason).toContain("JSON");
    expect(result.state === "skipped" && result.note).toContain("reply");
  });

  it("repairs a malformed reply with one strict JSON-only retry", async () => {
    const verdict = { checklist: checklist(), findings: [], note: "Read it." };
    const { lead, seen } = setup(["not json", verdict]);
    expect((await lead.review(pull)).state).toBe("ready");
    expect(seen).toHaveLength(2);
    expect(seen[1].user).toContain("JSON object only");
  });

  it("repairs JSON that parses but has no checklist", async () => {
    const verdict = { checklist: checklist(), findings: [], note: "Read it." };
    const { lead, seen } = setup([{ note: "no checklist" }, verdict]);
    expect((await lead.review(pull)).state).toBe("ready");
    expect(seen).toHaveLength(2);
    expect(seen[1].user).toContain("JSON object only");
  });

  it("posts the fallback when the repair also lacks a checklist", async () => {
    const { lead, seen } = setup([{ note: "a" }, { note: "b" }, "unused"]);
    expect(await lead.review(pull)).toMatchObject({
      state: "skipped",
      why: "invalid_reply",
    });
    expect(seen).toHaveLength(2);
  });

  it("posts the fallback only after the repair retry also fails", async () => {
    const { lead, seen } = setup(["not json", "still not json", "unused"]);
    expect(await lead.review(pull)).toMatchObject({
      state: "skipped",
      why: "invalid_reply",
    });
    expect(seen).toHaveLength(2);
  });

  describe("transient model errors", () => {
    it("retries with backoff and posts the review when a retry succeeds", async () => {
      const verdict = { checklist: checklist(), findings: [], note: "ok" };
      const { lead, calls, slept } = failing(2, verdict);
      expect((await lead.review(pull)).state).toBe("ready");
      expect(calls()).toBe(3);
      expect(slept).toHaveLength(2);
    });

    it("rethrows a non-transient error without retrying", async () => {
      const { lead, calls } = failing(10, {}, "AccessDeniedException");
      expect(await lead.review(pull)).toMatchObject({
        state: "skipped",
        why: "error",
      });
      expect(calls()).toBe(1);
    });

    it("falls back after two retries fail", async () => {
      const { lead, calls } = failing(10, {});
      expect(await lead.review(pull)).toMatchObject({
        state: "skipped",
        why: "throttle",
      });
      expect(calls()).toBe(3);
    });
  });

  describe("skippedNote", () => {
    const generic = "nothing here was checked by me";
    it("names the cause of each non-budget skip", () => {
      const causes = [
        ["error", "returned an error"],
        ["throttle", "throttled"],
        ["timeout", "timed out"],
        ["invalid_reply", "reply"],
        ["no_model", "no model is configured"],
      ] as const;
      const notes = new Set<string>();
      for (const [why, cause] of causes) {
        const note = skippedNote(why);
        notes.add(note);
        expect(note).toContain(cause);
        expect(note).not.toContain(generic);
        expect(note).toContain("Please check it in full.");
      }
      expect(notes.size).toBe(5);
    });

    it("gives decoy and repeat their own cause", () => {
      expect(skippedNote("decoy")).toContain("planted-instruction");
      expect(skippedNote("repeat")).toContain("same stop came again");
      expect(skippedNote("decoy")).not.toContain(generic);
    });

    it("leaves the budget text as it was", () => {
      for (const why of ["budget", "near_budget"] as const) {
        expect(skippedNote(why)).toBe(
          "I didn't read this PR: I'm at my share of the organization's monthly budget, so I do less now. Please check it in full.",
        );
        expect(skippedNote(why)).not.toContain(generic);
      }
    });

    it("classifies a failed model call without carrying its text", () => {
      expect(
        skipOfError(new Error("ThrottlingException: Too many requests")),
      ).toBe("throttle");
      expect(skipOfError(new Error("request timed out"))).toBe("timeout");
      const secret = "test-token-123";
      const why = skipOfError(new Error(`401 bad credentials ${secret}`));
      expect(why).toBe("error");
      expect(skippedNote(why)).not.toContain(secret);
    });
  });

  it("says when the PR has files that weren't fetched", () => {
    expect(diffOf([{ filename: "a.ts", patch: "+a" }], true)).toMatch(
      /^\[The PR has more files than were fetched/,
    );
  });

  it("trims a large diff, skipping lockfiles and snapshots, and still gets a verdict", async () => {
    const files = [
      { filename: "bun.lock", patch: "+lock\n".repeat(20_000) },
      { filename: "src/__snapshots__/a.snap", patch: "+snap\n".repeat(20_000) },
      ...Array.from({ length: 40 }, (_, i) => ({
        filename: `src/f${i}.ts`,
        patch: `+line ${i}\n`.repeat(2000),
      })),
    ];
    const diff = diffOf(files);
    expect(diff).not.toContain("+lock");
    expect(diff).not.toContain("+snap");
    // The cap on the files' text, plus the short header and the named-only lines.
    expect(diff.length).toBeLessThan(TOTAL_DIFF_CAP + 5_000);
    expect(diff).toContain("[cut:");
    expect(diff).toMatch(/^\[\d+ files; the diffs of \d+ are not shown/);
    expect(diff).toContain("diff not shown: the PR is too large");
    const { lead, seen } = setup([
      { checklist: checklist(), findings: [], note: "Read it." },
    ]);
    const result = await lead.review({ ...pull, diff });
    expect(result.state).toBe("ready");
    expect(seen[0].user.length).toBeLessThan(100_000);
  });

  it("near its share it reads nothing and says so; a person checks it in full", async () => {
    const { lead, seen } = setup([], { near: true });
    const result = await lead.review(pull);
    expect(result).toMatchObject({ state: "skipped", why: "near_budget" });
    expect(result.note).toContain("monthly budget");
    expect(seen).toHaveLength(0);
  });
});

describe("a worker giving up", () => {
  const gave = {
    owner: "acme",
    repository: "acme/app",
    taskId: "tsk_1",
    assignmentId: "asg_1",
    summary: "bun: command not found",
    restarts: 0,
    senior: false,
  };

  it("restarts it with another approach, hands it up, or escalates", async () => {
    const retry = setup([
      { action: "retry", cause: "Tool missing on the runner", hint: "use npm" },
    ]);
    expect(await retry.lead.gaveUp(gave)).toEqual({
      action: "retry",
      hint: "use npm",
      cause: "tool-missing-on-the-runner",
    });
    expect(
      await setup([
        { action: "senior", cause: "hard", hint: "take it from the top" },
      ]).lead.gaveUp(gave),
    ).toMatchObject({ action: "senior" });
    expect(
      await setup([
        { action: "escalate", cause: "x", reason: "needs a secret" },
      ]).lead.gaveUp(gave),
    ).toMatchObject({ action: "escalate", reason: "needs a secret" });
  });

  it("stops restarting after a few tries, and a senior isn't asked twice", async () => {
    const again = {
      action: "retry",
      cause: "x",
      hint: "again",
    };
    expect(
      (
        await setup([again]).lead.gaveUp({
          ...gave,
          restarts: MAX_LEAD_RESTARTS,
        })
      ).action,
    ).toBe("escalate");
    expect(
      (
        await setup([{ ...again, action: "senior" }]).lead.gaveUp({
          ...gave,
          senior: true,
        })
      ).action,
    ).toBe("escalate");
  });

  it("files one card when the same stall repeats, not one per run", async () => {
    const { lead, cards } = setup(
      Array.from({ length: STALL_CARD_AT + 2 }, () => ({
        action: "escalate",
        cause: "Tool missing on the runner",
        reason: "x",
      })),
    );
    for (let i = 0; i < STALL_CARD_AT + 2; i++) {
      await lead.gaveUp({ ...gave, assignmentId: `asg_${i}` });
    }
    expect(cards).toHaveLength(1);
    expect(cards[0].title).toContain("tool missing on the runner");
  });
});

const issuePayload = z.strictObject({
  title: z.string(),
  body: z.string(),
  assignees: z.array(z.string()).optional(),
});

const leadApp = () =>
  new GitHubApp({
    appId: "1",
    privateKey: "unused",
    webhookSecret: "unused",
    accountLogin: "kado-bot",
    appSlug: "kado-bot",
  });

/** A coordinator that keeps just what the Lead on GitHub touches. */
const fakeWorld = () => {
  const events = new Set<string>();
  const answers: Array<string> = [];
  const urgent: Array<unknown> = [];
  const added: Array<AddAssignmentInput> = [];
  const comments: Array<string> = [];
  const assignment: AssignmentRecord = {
    assignmentId: "asg_1",
    taskId: "tsk_1",
    kind: "code",
    title: "Add a flag",
    instructions: "Add the flag",
    repository: "acme/app",
    baseRef: "main",
    requiredCapabilities: [],
    state: "running",
    generation: 1,
    source: { kind: "github", deliveryId: "d1", context: {} },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  let answerable: "live" | "resumed" | undefined = "resumed";
  // Unit cases exercise the real coordinator and guard surface, with no storage traffic.
  const client = createDocumentClient(LOCAL_AWS_CONFIG);
  client.send = async () => {
    throw new Error("Unexpected DynamoDB access in Lead unit fixture");
  };
  const coordinator = new Coordinator({
    client,
    tableName: "lead-unit",
    artifacts: new FileArtifactStore(join(tmpdir(), "kado-lead-unit")),
  });
  coordinator.claimEvent = async (kind, id) => {
    if (events.has(`${kind}:${id}`)) {
      return false;
    }
    events.add(`${kind}:${id}`);
    return true;
  };
  coordinator.releaseEvent = async (kind, id) => {
    events.delete(`${kind}:${id}`);
  };
  coordinator.answer = async (_task, text) => {
    answers.push(text);
    return answerable;
  };
  coordinator.noteUrgent = async (_task, value) => {
    urgent.push(value);
  };
  coordinator.guard.noteGuardStop = async () => undefined;
  coordinator.getTask = async () => ({
    taskId: assignment.taskId,
    assignmentIds: [assignment.assignmentId],
    source: assignment.source,
    title: assignment.title,
    createdAt: assignment.createdAt,
  });
  coordinator.getAssignment = async () => assignment;
  coordinator.addAssignment = async (_task, input) => {
    added.push(input);
    return { assignmentId: "asg_2", duplicate: false };
  };
  const app = leadApp();
  Object.assign(app, {
    request: async (
      ...[, method, path, body]: Parameters<GitHubApp["request"]>
    ) => {
      if (method === "POST") {
        comments.push(issuePayload.pick({ body: true }).parse(body).body);
        return {};
      }
      if (path.endsWith("/comments?per_page=30")) {
        return [];
      }
      return { title: "Add a flag", body: "Add it" };
    },
  });
  return {
    attempt: {
      assignmentId: assignment.assignmentId,
      attemptId: "att_1",
      workerId: "worker_1",
      generation: assignment.generation,
      claimedAt: assignment.createdAt,
    },
    coordinator,
    app,
    answers,
    urgent,
    added,
    comments,
    events,
    setAnswerable: (v: typeof answerable) => (answerable = v),
    assignment,
  };
};

const where = { installationId: 1, owner: "acme", repo: "app" };

describe("the Lead on GitHub", () => {
  it("answers a stopped run, keeps its work first, and carries it on without a person", async () => {
    const world = fakeWorld();
    const { lead } = setup([
      { decision: "answer", answer: "Use npm.", record: "Use npm on runners" },
    ]);
    const saved: Array<string> = [];
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const result = await github.onStop({
      where,
      number: 3,
      assignment: world.assignment,
      kind: "guard_stop",
      question: "Kado's guard refused Bash under its egress rule: no",
      rule: "egress",
      live: false,
      save: async () => void saved.push("saved"),
    });
    expect(result.outcome).toBe("answered");
    expect(saved).toEqual(["saved"]);
    expect(world.answers).toEqual(["The Lead answered: Use npm."]);
    expect(world.comments[0]).toContain("Use npm.");
    expect(world.comments[0]).toContain("Recorded as a decision");
    // A redelivery of the same record doesn't answer twice.
    expect(
      await github.onStop({
        where,
        number: 3,
        assignment: world.assignment,
        kind: "guard_stop",
        question: "x",
        rule: "egress",
        live: false,
        save: async () => undefined,
      }),
    ).toEqual({ outcome: "handled" });
    expect(world.answers).toHaveLength(1);
  });

  it("a machine still waiting is answered live, without saving anything", async () => {
    const world = fakeWorld();
    world.setAnswerable("live");
    const { lead } = setup([
      { decision: "answer", answer: "Yes.", record: "Yes to flags" },
    ]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const saved: Array<string> = [];
    await github.onStop({
      where,
      number: 3,
      assignment: world.assignment,
      kind: "question",
      question: "Add a flag?",
      live: true,
      save: async () => void saved.push("saved"),
    });
    expect(saved).toEqual([]);
    expect(world.answers).toEqual(["The Lead answered: Yes."]);
  });

  it("a stop it can't resolve is urgent for the check-in and can be tried again", async () => {
    const world = fakeWorld();
    const { lead } = setup([
      { decision: "escalate", reason: "Needs a person.", options: [] },
    ]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const result = await github.onStop({
      where,
      number: 3,
      assignment: world.assignment,
      kind: "guard_stop",
      question: "refused",
      rule: "egress",
      live: false,
      save: async () => undefined,
    });
    expect(result.outcome).toBe("escalate");
    expect(world.urgent).toHaveLength(1);
    expect(world.urgent[0]).toMatchObject({
      kind: "guard_stop",
      assignmentId: "asg_1",
    });
    expect(world.answers).toHaveLength(0);
    // Nothing was settled: a redelivery asks again.
    expect(world.events.has("lead-stop:asg_1")).toBe(false);
    // But the sweep leaves it to the person it was escalated to.
    expect(world.events.has("lead-escalated:asg_1")).toBe(true);
  });

  it("a guard stop it answers is noted, so the same rule on the next run is a repeat", async () => {
    const world = fakeWorld();
    const noted: Array<unknown> = [];
    world.coordinator.guard.noteGuardStop = async (_t, noteStop) => {
      noted.push(noteStop);
      return undefined;
    };
    const { lead } = setup([
      { decision: "answer", answer: "Use npm.", record: "Use npm" },
    ]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    await github.onStop({
      where,
      number: 3,
      assignment: world.assignment,
      kind: "guard_stop",
      question: "refused",
      rule: "egress",
      live: false,
      save: async () => undefined,
    });
    expect(noted).toEqual([{ rule: "egress", assignmentId: "asg_1" }]);
  });

  it("a planted-instruction stop is urgent and never answered", async () => {
    const world = fakeWorld();
    const { lead, seen } = setup([]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const result = await github.onStop({
      where,
      number: 3,
      assignment: world.assignment,
      kind: "guard_stop",
      question: "x",
      rule: "decoy",
      live: false,
      save: async () => undefined,
    });
    expect(result).toEqual({ outcome: "skipped", why: "decoy" });
    expect(world.urgent).toHaveLength(1);
    expect(seen).toHaveLength(0);
  });

  it("a worker giving up is urgent, and the Lead restarts it with its hint", async () => {
    const world = fakeWorld();
    const { lead } = setup([
      {
        action: "retry",
        cause: "tool missing",
        hint: "use npm instead of bun",
      },
    ]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const attempt: AttemptRecord = {
      ...world.attempt,
      result: { kind: "agent_failed", summary: "bun: not found" },
    };
    const result = await github.onGaveUp({
      where,
      number: 3,
      assignment: world.assignment,
      attempt,
      restartable: true,
    });
    expect(result).toMatchObject({ action: "retry" });
    expect(world.urgent[0]).toMatchObject({ kind: "gave_up" });
    expect(world.added).toHaveLength(1);
    expect(world.added[0].instructions).toContain("use npm instead of bun");
    expect(world.added[0].source.deliveryId).toBe("lead:asg_1");
    // The same delivery again restarts nothing more.
    expect(
      await github.onGaveUp({
        where,
        number: 3,
        assignment: world.assignment,
        attempt,
        restartable: true,
      }),
    ).toEqual({ action: "handled" });
    expect(world.added).toHaveLength(1);
  });

  it("a worker giving up on a follow-up is urgent but never restarted from the card", async () => {
    const world = fakeWorld();
    const { lead } = setup([{ action: "retry", cause: "x", hint: "again" }]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    await github.onGaveUp({
      where,
      number: 5,
      assignment: world.assignment,
      attempt: undefined,
      restartable: false,
    });
    expect(world.urgent).toHaveLength(1);
    expect(world.added).toHaveLength(0);
  });

  it("reads a guard stop from the delivery with its target redacted, and carries on once answered", async () => {
    const world = fakeWorld();
    const { lead, seen } = setup([
      {
        decision: "answer",
        answer: "Use the mirror.",
        record: "Fetch from the mirror",
      },
    ]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const attempt: AttemptRecord = {
      ...world.attempt,
      result: {
        kind: "needs_permission",
        summary:
          "I stopped.\n\nQuestion: Kado's guard refused Bash (curl -H 'Authorization: Bearer abcdef0123456789abcdef0123456789' https://x.example/y) under its egress rule: `curl` reaches x.example, which isn't allowed. My work so far is saved; reply here to carry on.",
      },
    };
    const outcome = await github.onDelivery(
      { ...where, defaultBranch: "main", branchTemplate: "x", issueNumber: 3 },
      { state: "failed", taskId: "tsk_1" },
      world.assignment,
      attempt,
      async () => undefined,
    );
    expect(outcome).toEqual({ handled: true });
    expect(seen[0].user).toContain("under its egress rule");
    expect(seen[0].user).not.toContain("abcdef0123456789");
  });

  it("tells the person what the Lead made of a question it couldn't answer", async () => {
    const world = fakeWorld();
    const { lead } = setup([
      {
        decision: "escalate",
        reason: "It's a naming taste call.",
        options: ["Option A: flag", "Option B: toggle"],
        recommendation: "Option A",
      },
    ]);
    const github = new GitHubLead(
      world.app,
      world.coordinator,
      lead,
      () => undefined,
    );
    const outcome = await github.onDelivery(
      { ...where, defaultBranch: "main", branchTemplate: "x", issueNumber: 3 },
      {
        state: "waiting_for_input",
        taskId: "tsk_1",
        detail: { question: "Name it?" },
      },
      world.assignment,
      undefined,
      async () => undefined,
    );
    expect(outcome.handled).toBe(false);
    expect(outcome.note).toContain("naming taste call");
    expect(outcome.note).toContain("- Option B: toggle");
    expect(outcome.note).toContain("I'd pick: Option A");
  });
});

const sweepWith = (options: {
  spend?: { near?: boolean; over?: boolean };
  pulls?: Array<PullRequestRecord>;
  tasks?: Array<TaskRecord>;
  answered?: boolean;
}) => {
  const reconciled: Array<number> = [];
  const asked: Array<string> = [];
  const { lead } = setup([], options.spend);
  const { coordinator, app, assignment } = fakeWorld();
  coordinator.listPullRequests = async () => options.pulls ?? [];
  coordinator.listStalledTasks = async () => options.tasks ?? [];
  coordinator.getTask = async () => undefined;
  coordinator.getAssignment = async () => ({
    ...assignment,
    updatedAt: "2026-11-20T10:00:00.000Z",
    source: {
      kind: "github",
      deliveryId: "d",
      context: {
        installationId: 1,
        owner: "acme",
        repo: "app",
        issueNumber: 3,
        defaultBranch: "main",
      },
    },
  });
  const github = new GitHubLead(app, coordinator, lead, () => undefined);
  github.onStop = async (args) => {
    asked.push(args.question);
    return options.answered
      ? { outcome: "answered", answer: "x", decision: "y" }
      : { outcome: "escalate", reason: "r", options: [] };
  };
  const pulls = new GitHubPullRequests(app, coordinator);
  pulls.reconcile = async (record) => {
    reconciled.push(record.number);
    return undefined;
  };
  const sweep = new LeadSweep(
    coordinator,
    pulls,
    github,
    () => Date.parse("2026-11-20T12:00:00.000Z"),
    () => undefined,
  );
  return { sweep, reconciled, asked };
};

const sweepPull = (
  number: number,
  lead?: { sha: string },
): PullRequestRecord => ({
  taskId: `tsk_pr_${number}`,
  repository: "acme/app",
  number,
  installationId: 1,
  applied: { sha: "a".repeat(40), phase: "validated", at: "t" },
  lead: lead && { ...lead, state: "ready", at: "t" },
});

const waiting = (
  taskId: string,
  extra: Partial<TaskRecord> = {},
): TaskRecord => ({
  title: "Add a flag",
  source: { kind: "github", deliveryId: `d-${taskId}` },
  createdAt: "2026-11-20T10:00:00.000Z",
  assignmentIds: ["asg_1"],
  taskId,
  waiting: {
    assignmentId: "asg_1",
    question: "Which prefix?",
    hasSession: false,
  },
  ...extra,
});

describe("the Lead's sweep", () => {
  it("reads open PRs the Lead hasn't read at their head commit, and no others", async () => {
    const { sweep, reconciled } = sweepWith({
      pulls: [
        sweepPull(1),
        sweepPull(2, { sha: "a".repeat(40) }),
        sweepPull(3, { sha: "b".repeat(40) }),
      ],
    });
    expect((await sweep.run()).pulls).toBe(2);
    expect(reconciled).toEqual([1, 3]);
  });

  it("takes up a question that has waited, but not a plan, a wait on other work or urgent work", async () => {
    const { sweep, asked } = sweepWith({
      answered: true,
      tasks: [
        waiting("tsk_1"),
        waiting("tsk_2", {
          waiting: {
            assignmentId: "a",
            question: "q",
            hasSession: false,
            on: ["acme/app#1"],
          },
        }),
        waiting("tsk_3", {
          urgent: {
            kind: "gave_up",
            assignmentId: "asg_1",
            reason: "stopped",
            at: "2026-11-20T10:00:00.000Z",
          },
        }),
      ],
    });
    const result = await sweep.run();
    expect(asked).toEqual(["Which prefix?"]);
    expect(result.answered).toBe(1);
  });

  it("asks the Lead about a question that went to a person once, not every sweep", async () => {
    const { sweep, asked } = sweepWith({
      tasks: [waiting("tsk_1")],
    });
    await sweep.run();
    await sweep.run();
    expect(asked).toEqual(["Which prefix?"]);
  });

  it("does nothing for an organization whose Lead is at or near its share, and says so", async () => {
    for (const spend of [{ over: true }, { near: true }]) {
      const { sweep, reconciled, asked } = sweepWith({
        spend,
        pulls: [sweepPull(1)],
        tasks: [
          waiting("tsk_1", {
            waiting: {
              assignmentId: "asg_1",
              question: "q",
              hasSession: false,
            },
          }),
        ],
      });
      expect(await sweep.run()).toEqual({
        pulls: 0,
        answered: 0,
        skipped: ["acme"],
        baseCiOpened: 0,
        baseCiStarted: 0,
      });
      expect(reconciled).toEqual([]);
      expect(asked).toEqual([]);
    }
  });

  it("marks truncated PR diffs explicitly as partial in Lead review prompts", async () => {
    const { lead, seen } = setup([
      { verdict: "hold", summary: "Diff was truncated.", findings: [] },
    ]);
    await lead.review({
      owner: "acme",
      repository: "acme/app",
      number: 12,
      sha: "abc1234",
      title: "Large PR",
      card: "card",
      description: "desc",
      threads: "",
      checks: "green",
      facts: { ci: true, conflicts: false },
      diff: "x".repeat(60_500),
    });
    expect(seen[0].user).toContain(
      "## The diff (PARTIAL — truncated, do NOT approve unseen code as complete)",
    );
    expect(seen[0].user).toContain(
      "[Truncated: showing first 60000 of 60500 characters — partial input]",
    );
  });
});

describe("base-branch CI breakage detection (pure)", () => {
  it("does not trigger when fewer than 2 PRs fail the check", () => {
    expect(
      detectBaseCiBreakages({
        repository: "acme/app",
        pullFailures: [{ number: 10, failedChecks: ["test"] }],
        defaultBranchFailures: [
          {
            checkName: "test",
            runUrl: "https://github.com/acme/app/actions/runs/1",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("does not trigger when 2+ PRs fail a check that is green on the default branch", () => {
    expect(
      detectBaseCiBreakages({
        repository: "acme/app",
        pullFailures: [
          { number: 10, failedChecks: ["test"] },
          { number: 11, failedChecks: ["test"] },
        ],
        defaultBranchFailures: [],
      }),
    ).toEqual([]);
  });

  it("triggers when 2+ PRs fail the same check (case-insensitive) and default branch HEAD fails it", () => {
    const breakages = detectBaseCiBreakages({
      repository: "acme/app",
      pullFailures: [
        { number: 14, failedChecks: ["Test", "lint"] },
        { number: 12, failedChecks: ["test", "test"] },
        { number: 15, failedChecks: ["lint"] },
      ],
      defaultBranchFailures: [
        {
          checkName: "TEST",
          runUrl: "https://github.com/acme/app/actions/runs/999",
          sha: "deadbeef1234",
        },
      ],
    });
    expect(breakages).toEqual([
      {
        repository: "acme/app",
        checkName: "TEST",
        defaultBranchRunUrl: "https://github.com/acme/app/actions/runs/999",
        defaultBranchSha: "deadbeef1234",
        affectedPrNumbers: [12, 14],
      },
    ]);
  });

  it("extracts failing check runs using each check's newest run", () => {
    const failed = failingCheckRunsOf([
      {
        name: "test",
        status: "completed",
        conclusion: "failure",
        started_at: "2026-12-16T01:00:00Z",
        html_url: "https://github.com/acme/app/runs/1",
      },
      {
        name: "Test",
        status: "completed",
        conclusion: "success",
        started_at: "2026-12-16T02:00:00Z",
        html_url: "https://github.com/acme/app/runs/2",
      },
      {
        name: "build",
        status: "completed",
        conclusion: "failure",
        started_at: "2026-12-16T01:30:00Z",
        html_url: "https://github.com/acme/app/runs/3",
        head_sha: "abc123",
      },
      {
        name: "e2e",
        status: "in_progress",
        conclusion: null,
        started_at: "2026-12-16T02:00:00Z",
      },
    ]);
    expect(failed).toEqual([
      {
        checkName: "build",
        runUrl: "https://github.com/acme/app/runs/3",
        sha: "abc123",
      },
    ]);
  });

  it("matches dedup markers case-insensitively across encoded and plain names", () => {
    const marker = baseCiMarker("CI / Unit Tests");
    expect(hasBaseCiMarker(`Body\n${marker}`, "ci / unit tests")).toBe(true);
    expect(
      hasBaseCiMarker(
        "Body\n<!-- kado:base-ci:CI / Unit Tests -->",
        "ci / unit tests",
      ),
    ).toBe(true);
    expect(hasBaseCiMarker(`Body\n${marker}`, "lint")).toBe(false);
  });

  it("resolves baseCi policy with repo > board > org precedence", () => {
    expect(resolveBaseCiPolicy({})).toBeUndefined();

    const orgOnly = resolveBaseCiPolicy({
      orgSettings: OrgSettings.parse({
        baseCi: { enabled: true, maxOpenPullShas: 15 },
      }),
    });
    expect(orgOnly).toEqual({
      enabled: true,
      minBlockedPulls: 2,
      maxOpenPullShas: 15,
      maxCardsPerSweep: 1,
    });

    const boardOverridesOrg = resolveBaseCiPolicy({
      orgSettings: OrgSettings.parse({ baseCi: { enabled: true } }),
      boardSettings: BoardSettings.parse({ baseCi: { enabled: false } }),
    });
    expect(boardOverridesOrg?.enabled).toBe(false);

    const repoOverridesBoth = resolveBaseCiPolicy({
      orgSettings: OrgSettings.parse({ baseCi: { enabled: false } }),
      boardSettings: BoardSettings.parse({ baseCi: { enabled: false } }),
      repoSettings: RepositorySettings.parse({
        baseCi: { enabled: true, minBlockedPulls: 4, maxCardsPerSweep: 3 },
      }),
    });
    expect(repoOverridesBoth).toEqual({
      enabled: true,
      minBlockedPulls: 4,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 3,
    });
  });

  it("groups simultaneous breakages by (repository, defaultBranchSha) and embeds markers for every check", () => {
    const groups = groupBaseCiBreakages([
      {
        repository: "acme/app",
        checkName: "test",
        defaultBranchSha: "sha1",
        defaultBranchRunUrl: "https://github.com/acme/app/runs/2",
        affectedPrNumbers: [12, 10],
      },
      {
        repository: "acme/app",
        checkName: "lint",
        defaultBranchSha: "sha1",
        defaultBranchRunUrl: "https://github.com/acme/app/runs/1",
        affectedPrNumbers: [14, 10],
      },
      {
        repository: "acme/app",
        checkName: "build",
        defaultBranchSha: "sha2",
        affectedPrNumbers: [20, 21],
      },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].breakages.map((b) => b.checkName)).toEqual([
      "lint",
      "test",
    ]);
    expect(groups[0].affectedPrNumbers).toEqual([10, 12, 14]);
    expect(groups[1].breakages.map((b) => b.checkName)).toEqual(["build"]);

    const title = formatBaseCiIssueTitle(["lint", "test"], "main");
    expect(title).toContain("`lint`");
    expect(title).toContain("`test`");
    expect(title).toContain("`main`");

    const body = formatBaseCiIssueBody({
      defaultBranch: "main",
      group: groups[0],
    });
    expect(hasBaseCiMarker(body, "lint")).toBe(true);
    expect(hasBaseCiMarker(body, "test")).toBe(true);
    expect(body).toContain("https://github.com/acme/app/runs/1");
    expect(body).toContain("https://github.com/acme/app/runs/2");
    expect(body).toContain("#10");
    expect(body).toContain("#12");
    expect(body).toContain("#14");

    const notice = formatBaseCiSlackNotice({
      repository: "acme/app",
      defaultBranch: "main",
      checkNames: ["lint", "test"],
      issueNumber: 101,
      issueUrl: "https://github.com/acme/app/issues/101",
      affectedPrNumbers: [10, 12, 14],
      started: true,
    });
    expect(notice).toContain("`lint`, `test`");
    expect(notice).toContain("#10, #12, #14");
  });
});

const paginate = (items: unknown, path: string) => {
  // Pass malformed responses through to the sweep's own validation.
  if (!Array.isArray(items)) {
    return items;
  }
  const query = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
  const params = new URLSearchParams(query);
  const perPage = Number(params.get("per_page")) || 100;
  const page = Number(params.get("page")) || 1;
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
};

const repoFailure = (sha: string) => ({
  openPulls: [
    { number: 1, head: { sha: `${sha}_1` } },
    { number: 2, head: { sha: `${sha}_2` } },
  ],
  checkRunsByRef: {
    main: {
      check_runs: [
        {
          name: "test",
          status: "completed",
          conclusion: "failure",
          head_sha: sha,
        },
      ],
    },
    [`${sha}_1`]: {
      check_runs: [
        { name: "test", status: "completed", conclusion: "failure" },
      ],
    },
    [`${sha}_2`]: {
      check_runs: [
        { name: "test", status: "completed", conclusion: "failure" },
      ],
    },
  },
});

describe("base-branch CI breakage sweep (end-to-end)", () => {
  let dynamo: DynamoDbLocal;
  let tableCount = 0;

  beforeAll(async () => {
    dynamo = await startDynamoDbLocal();
  }, 120_000);

  afterAll(async () => {
    await dynamo?.stop();
  });

  const BOARD_FIELDS = {
    nodes: [
      {
        __typename: "ProjectV2SingleSelectField",
        id: "F_status",
        name: "Status",
        options: [
          { id: "O_ready", name: "Ready" },
          { id: "O_doing", name: "Doing" },
          { id: "O_review", name: "Review" },
          { id: "O_testing", name: "Testing" },
        ],
      },
    ],
  };

  interface RepoFixture {
    readonly openPulls?: unknown;
    readonly repoInfo?: unknown;
    readonly commitInfo?: unknown;
    readonly defaultBranchSha?: string;
    readonly checkRunsByRef?: Record<string, unknown>;
    readonly openIssues?: unknown;
    readonly baseCi?: z.input<typeof BaseCiPolicy>;
  }

  const setupBaseCi = async (
    opts: Omit<RepoFixture, "baseCi"> & {
      extraRepos?: Record<string, RepoFixture>;
      capUsd?: number;
      poolSlots?: number;
      spend?: { near?: boolean; over?: boolean };
      noModel?: boolean;
      withBoard?: boolean;
      boardBaseCi?: z.input<typeof BaseCiPolicy> | null;
      orgBaseCi?: z.input<typeof BaseCiPolicy>;
      repoBaseCi?: z.input<typeof BaseCiPolicy>;
      withSlack?: boolean;
      slackThrows?: boolean;
      failStatus?: Record<string, number>;
      onIssueCreated?: (
        created: {
          number: number;
          node_id: string;
        },
        coordinator: Coordinator,
      ) => Promise<void>;
      onOpenIssuesFetched?: (
        repository: string,
        coordinator: Coordinator,
      ) => Promise<void>;
    },
  ) => {
    const configureCoordinator = async () => {
      const tableName = `kado-lead-base-ci-${++tableCount}`;
      await createTable(dynamo.endpoint, tableName);
      const coordinator = new Coordinator({
        client: createDocumentClient({
          ...LOCAL_AWS_CONFIG,
          endpoint: dynamo.endpoint,
        }),
        tableName,
        artifacts: new FileArtifactStore(
          await mkdtemp(join(tmpdir(), "kado-lead-art-")),
        ),
      });

      if (opts.capUsd !== undefined) {
        await coordinator.setMonthlyCap("acme", opts.capUsd);
      }
      if (opts.orgBaseCi !== undefined) {
        await coordinator.putOrgSettings(
          "acme",
          OrgSettings.parse({
            ...(await coordinator.getOrgSettings("acme")),
            baseCi: opts.orgBaseCi,
          }),
        );
      }
      if (opts.repoBaseCi !== undefined) {
        await coordinator.putRepository(
          "acme/app",
          RepositorySettings.parse({ baseCi: opts.repoBaseCi }),
        );
      }
      if (opts.poolSlots !== undefined) {
        await coordinator.pools.put(
          "p_acme",
          PoolSettings.parse({ mode: "on-demand", slots: opts.poolSlots }),
        );
        await coordinator.pools.assignOwner("acme", "p_acme");
      }
      return coordinator;
    };
    const coordinator = await configureCoordinator();

    const createdIssues: Array<
      {
        repository: string;
        number: number;
        node_id: string;
        html_url: string;
      } & z.infer<typeof issuePayload>
    > = [];
    const restCalls: Array<{ method: string; path: string }> = [];
    const boardMutations: Array<{
      query: string;
      variables: Record<string, unknown>;
    }> = [];
    const boardColumns = new Map<string, string>();
    const slackPosts: Array<{ team: string; channel: string; text: string }> =
      [];
    const logs: Array<Record<string, unknown>> = [];

    const openIssuesByRepo = new Map<string, Array<unknown>>();
    const fixtures = new Map<string, RepoFixture>();
    fixtures.set("acme/app", {
      openPulls: opts.openPulls,
      repoInfo: opts.repoInfo,
      commitInfo: opts.commitInfo,
      defaultBranchSha: opts.defaultBranchSha,
      checkRunsByRef: opts.checkRunsByRef,
      openIssues: opts.openIssues,
    });
    const addRepository = async (name: string, fixture: RepoFixture) => {
      fixtures.set(name, fixture);
      await coordinator.putRepository(
        name,
        RepositorySettings.parse({ baseCi: fixture.baseCi }),
      );
    };
    const loadRepositories = async () => {
      for (const [name, fixture] of Object.entries(opts.extraRepos ?? {})) {
        await addRepository(name, fixture);
      }
      for (const [name, fixture] of fixtures) {
        openIssuesByRepo.set(
          name,
          Array.isArray(fixture.openIssues) ? [...fixture.openIssues] : [],
        );
      }
    };
    await loadRepositories();
    const app = leadApp();
    const boardField = (query: string, variables: Record<string, unknown>) => {
      if (query.includes("fieldValueByName")) {
        const col = boardColumns.get(String(variables.item));
        return { node: { fieldValueByName: col ? { name: col } : null } };
      }
      if (query.includes("updateProjectV2ItemFieldValue")) {
        // Sprint updates use iterationId; only column changes affect boardColumns.
        const val = z
          .object({ singleSelectOptionId: z.string().optional() })
          .parse(variables.value).singleSelectOptionId;
        if (val === "O_ready") {
          boardColumns.set(String(variables.item), "Ready");
        }
        return {
          updateProjectV2ItemFieldValue: {
            projectV2Item: { id: String(variables.item) },
          },
        };
      }
      return {};
    };
    const checkRuns = (fixture: RepoFixture, path: string) => {
      const match = /\/commits\/([^/?]+)\/check-runs/.exec(path);
      const ref = match ? decodeURIComponent(match[1]) : "";
      const byRef = fixture.checkRunsByRef ?? {};
      if (!(ref in byRef)) {
        return { check_runs: [] };
      }
      const raw = byRef[ref];
      const page = z
        .object({ check_runs: z.array(z.unknown()) })
        .safeParse(raw);
      return page.success
        ? { check_runs: paginate(page.data.check_runs, path) }
        : raw;
    };
    const readCommit = (
      fixture: RepoFixture,
      path: string,
      repoName: string,
    ) => {
      if (path.includes("/check-runs")) {
        return checkRuns(fixture, path);
      }
      if (path.startsWith(`/repos/${repoName}/commits/`)) {
        return (
          fixture.commitInfo ?? {
            sha: fixture.defaultBranchSha ?? "basesha_default",
          }
        );
      }
      return {};
    };
    const issueBucket = (name: string) =>
      openIssuesByRepo.has(name) ? name : name.toLowerCase();
    const readIssues = async (
      fixture: RepoFixture,
      path: string,
      repoName: string,
    ) => {
      await opts.onOpenIssuesFetched?.(repoName, coordinator);
      const issues = openIssuesByRepo.get(issueBucket(repoName)) ?? [];
      return fixture.openIssues !== undefined &&
        !Array.isArray(fixture.openIssues)
        ? fixture.openIssues
        : paginate(issues, path);
    };
    const readRepo = async (
      fixture: RepoFixture,
      path: string,
      repoName: string,
    ) => {
      if (path.startsWith(`/repos/${repoName}/pulls?state=open`)) {
        return paginate(fixture.openPulls ?? [], path);
      }
      if (path.startsWith(`/repos/${repoName}/issues?state=open`)) {
        return readIssues(fixture, path, repoName);
      }
      if (path.includes("/comments")) {
        return [];
      }
      return readCommit(fixture, path, repoName);
    };
    const createIssue = async (repoName: string, body: unknown) => {
      const payload = issuePayload.parse(body);
      const number = 100 + createdIssues.length + 1;
      const node_id = `I_fix_${number}`;
      const html_url = `https://github.com/${repoName}/issues/${number}`;
      const record = {
        repository: repoName,
        number,
        node_id,
        html_url,
        ...payload,
      };
      createdIssues.push(record);
      const issueBucketKey = issueBucket(repoName);
      const issues = openIssuesByRepo.get(issueBucketKey) ?? [];
      issues.push({
        number,
        title: payload.title,
        body: payload.body,
        html_url,
      });
      openIssuesByRepo.set(issueBucketKey, issues);
      await opts.onIssueCreated?.({ number, node_id }, coordinator);
      return { number, node_id, html_url };
    };
    const routeRequest = (
      repoName: string,
      fixture: RepoFixture,
      ...[, method, path, body]: Parameters<GitHubApp["request"]>
    ) => {
      if (`${method} ${path}` === `POST /repos/${repoName}/issues`) {
        return createIssue(repoName, body);
      }
      if (method !== "GET") {
        return {};
      }
      if (path === `/repos/${repoName}`) {
        return (
          fixture.repoInfo ?? {
            id: 1,
            default_branch: "main",
            owner: { login: "acme", type: "Organization" },
          }
        );
      }
      return readRepo(fixture, path, repoName);
    };
    const failures = opts.failStatus ?? {};
    Object.assign(app, {
      serves: () => true,
      servesRepository: () => true,
      installationFor: async () => 1,
      graphql: async (
        _id: number,
        query: string,
        variables: Record<string, unknown> = {},
      ) => {
        boardMutations.push({ query, variables });
        if (query.includes("repositoryOwner")) {
          return {
            repositoryOwner: {
              projectV2: { id: "P_1", title: "Acme", fields: BOARD_FIELDS },
            },
          };
        }
        if (query.includes("items(first")) {
          return {
            node: {
              items: {
                totalCount: 0,
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          };
        }
        if (query.includes("addProjectV2ItemById")) {
          return {
            addProjectV2ItemById: {
              item: { id: `PVTI_${String(variables.content)}` },
            },
          };
        }
        return boardField(query, variables);
      },
      request: async (...args: Parameters<GitHubApp["request"]>) => {
        const [, method, path] = args;
        restCalls.push({ method, path });
        const key = `${method} ${path}`;
        const fail = failures[key];
        if (fail) {
          throw new GitHubError(fail, `${key}: ${fail}`);
        }
        const repoMatch = /^\/repos\/([^/]+\/[^/?]+)/.exec(path);
        const repoName = repoMatch ? repoMatch[1] : "";
        const repoKey = repoName.toLowerCase();
        const fixture = fixtures.get(repoName) ?? fixtures.get(repoKey);
        if (!fixture) {
          return {};
        }
        return routeRequest(repoName, fixture, ...args);
      },
      requestRendered: async () => ({ body_html: "" }),
    });

    const boards = new GitHubBoards(app, coordinator, (l) => logs.push(l));
    const configureBoard = async () => {
      const boardBaseCi =
        opts.boardBaseCi === undefined
          ? { enabled: true }
          : (opts.boardBaseCi ?? undefined);
      const boardSettingsInput: z.input<typeof BoardSettings> = {
        field: "Status",
        ready: ["Ready"],
        columns: { working: "Doing", review: "Review", testing: "Testing" },
      };
      if (boardBaseCi !== undefined) {
        boardSettingsInput.baseCi = boardBaseCi;
      }
      if (opts.withSlack !== false) {
        boardSettingsInput.checkin = {
          enabled: true,
          team: "T0ACME",
          channel: "C0ENG",
        };
      }
      await boards.set("acme/1", BoardSettings.parse(boardSettingsInput));
    };
    if (opts.withBoard !== false) {
      await configureBoard();
    }

    await coordinator.putPullRequest({
      repository: "acme/app",
      number: 10,
      taskId: "tsk_pr_10",
      installationId: 1,
      applied: { sha: "sha10", phase: "failed", at: "2026-12-16T00:00:00Z" },
      lead: {
        sha: "sha10",
        state: "ready",
        at: "2026-12-16T00:00:00Z",
        rounds: 0,
      },
    });

    const integration = new GitHubIntegration(
      app,
      "secret",
      (l) => logs.push(l),
      boards,
      undefined,
      undefined,
      undefined,
      coordinator,
    );

    const { lead } = setup([], opts.spend, { noModel: opts.noModel });
    const githubLead = new GitHubLead(app, coordinator, lead, (l) =>
      logs.push(l),
    );
    const pulls = new GitHubPullRequests(app, coordinator);
    pulls.reconcile = async () => undefined;

    // Reset setup-time board/REST activity so specs observe sweep-only calls.
    boardMutations.length = 0;
    restCalls.length = 0;

    const sweep = new LeadSweep(
      coordinator,
      pulls,
      githubLead,
      () => Date.parse("2026-12-16T06:00:00Z"),
      (l) => logs.push(l),
      {
        app,
        boards,
        integration,
        notifySlack: async (team, channel, text) => {
          if (opts.slackThrows) {
            throw new Error("slack_unavailable: xoxb-never-leak");
          }
          slackPosts.push({ team, channel, text });
          return true;
        },
      },
    );

    return {
      coordinator,
      sweep,
      createdIssues,
      restCalls,
      boardMutations,
      boardColumns,
      slackPosts,
      logs,
      openIssuesByRepo,
      fixtures,
      failStatus: failures,
    };
  };

  it("opens a fix card, places it in ready, starts work when budget/WIP allow, notifies Slack, and deduplicates repeat sweeps", async () => {
    const ctx = await setupBaseCi({
      poolSlots: 2,
      openPulls: [
        { number: 10, head: { sha: "sha10" } },
        { number: 11, head: { sha: "sha11" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "test",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/app/actions/runs/777",
              head_sha: "basesha999",
            },
          ],
        },
        sha10: {
          check_runs: [
            { name: "Test", status: "completed", conclusion: "failure" },
          ],
        },
        sha11: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const first = await ctx.sweep.run();
    expect(first.baseCiOpened).toBe(1);
    expect(first.baseCiStarted).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);

    const issue = ctx.createdIssues[0];
    expect(issue.title).toContain("test");
    expect(issue.title).toContain("main");
    expect(issue.assignees).toEqual(["kado-bot"]);
    expect(issue.body).toContain(
      "https://github.com/acme/app/actions/runs/777",
    );
    expect(issue.body).toContain("basesha999");
    expect(issue.body).toContain("#10");
    expect(issue.body).toContain("#11");
    expect(issue.body).toContain("<!-- kado:base-ci:test -->");

    // Placed on the board's first ready column in both GitHub GraphQL and DynamoDB.
    expect(
      ctx.boardMutations.some((m) => m.query.includes("addProjectV2ItemById")),
    ).toBe(true);
    expect(
      ctx.boardMutations.some((m) =>
        m.query.includes("updateProjectV2ItemFieldValue"),
      ),
    ).toBe(true);
    const items = await ctx.coordinator.boardItems(issue.node_id);
    expect(items[0]?.column).toBe("Ready");

    // Task started for the opened issue.
    const task = await ctx.coordinator.taskForConversation(
      `github:${issue.node_id}`,
    );
    expect(task).toBeDefined();
    expect(task?.title).toBe(issue.title);

    // Concise Slack notice posted with clickable link.
    expect(ctx.slackPosts).toHaveLength(1);
    expect(ctx.slackPosts[0]).toMatchObject({
      team: "T0ACME",
      channel: "C0ENG",
    });
    expect(ctx.slackPosts[0].text).toContain(issue.html_url);
    expect(ctx.slackPosts[0].text).toContain("#10");
    expect(ctx.slackPosts[0].text).toContain("#11");

    // Repeat sweep sees the open issue marker and creates 0 new issues.
    const second = await ctx.sweep.run();
    expect(second.baseCiOpened).toBe(0);
    expect(second.baseCiStarted).toBe(0);
    expect(ctx.createdIssues).toHaveLength(1);
    expect(ctx.slackPosts).toHaveLength(1);
  });

  it("does nothing (0 GitHub API calls) by default when baseCi is unset or enabled=false", async () => {
    const failingFixture = {
      openPulls: [
        { number: 20, head: { sha: "sha20" } },
        { number: 21, head: { sha: "sha21" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "lint",
              status: "completed",
              conclusion: "failure",
              head_sha: "basesha_unset",
            },
          ],
        },
        sha20: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
        sha21: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
      },
    };

    const unsetCtx = await setupBaseCi({
      ...failingFixture,
      boardBaseCi: null,
    });
    const unsetRes = await unsetCtx.sweep.run();
    expect(unsetRes.baseCiOpened).toBe(0);
    expect(unsetRes.baseCiStarted).toBe(0);
    expect(unsetCtx.restCalls).toEqual([]);
    expect(unsetCtx.createdIssues).toHaveLength(0);
    expect(unsetCtx.boardMutations).toHaveLength(0);
    expect(unsetCtx.slackPosts).toHaveLength(0);

    const disabledCtx = await setupBaseCi({
      ...failingFixture,
      boardBaseCi: { enabled: false },
    });
    const disabledRes = await disabledCtx.sweep.run();
    expect(disabledRes.baseCiOpened).toBe(0);
    expect(disabledRes.baseCiStarted).toBe(0);
    expect(disabledCtx.restCalls).toEqual([]);
    expect(disabledCtx.createdIssues).toHaveLength(0);
    expect(disabledCtx.boardMutations).toHaveLength(0);
    expect(disabledCtx.slackPosts).toHaveLength(0);
  });

  it("enforces org/board/repo precedence end-to-end before calling GitHub", async () => {
    const failingFixture = {
      openPulls: [
        { number: 22, head: { sha: "sha22" } },
        { number: 23, head: { sha: "sha23" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "lint",
              status: "completed",
              conclusion: "failure",
              head_sha: "basesha_prec",
            },
          ],
        },
        sha22: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
        sha23: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
      },
    };

    // Board enabled=false overrides org enabled=true -> 0 GitHub API calls.
    const boardDisables = await setupBaseCi({
      ...failingFixture,
      orgBaseCi: { enabled: true },
      boardBaseCi: { enabled: false },
    });
    const boardRes = await boardDisables.sweep.run();
    expect(boardRes.baseCiOpened).toBe(0);
    expect(boardDisables.restCalls).toEqual([]);

    // Repo enabled=true overrides board enabled=false and org enabled=false -> opens card.
    const repoEnables = await setupBaseCi({
      ...failingFixture,
      orgBaseCi: { enabled: false },
      boardBaseCi: { enabled: false },
      repoBaseCi: { enabled: true },
    });
    const repoRes = await repoEnables.sweep.run();
    expect(repoRes.baseCiOpened).toBe(1);
    expect(repoEnables.createdIssues).toHaveLength(1);
  });

  it("skips before mutating GitHub, boards, or Slack when over org budget, Lead-skipped, or at WIP capacity", async () => {
    const failingFixture = {
      openPulls: [
        { number: 20, head: { sha: "sha20" } },
        { number: 21, head: { sha: "sha21" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "lint",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/app/actions/runs/888",
            },
          ],
        },
        sha20: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
        sha21: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
      },
    };

    // 1. Over org budget -> 0 GitHub API calls, 0 issues, 0 board moves, 0 Slack posts.
    const overBudgetCtx = await setupBaseCi({
      ...failingFixture,
      capUsd: 0,
    });
    const budgetRes = await overBudgetCtx.sweep.run();
    expect(budgetRes.baseCiOpened).toBe(0);
    expect(budgetRes.baseCiStarted).toBe(0);
    expect(overBudgetCtx.restCalls).toEqual([]);
    expect(overBudgetCtx.createdIssues).toHaveLength(0);
    expect(overBudgetCtx.boardMutations).toHaveLength(0);
    expect(overBudgetCtx.slackPosts).toHaveLength(0);
    expect(await overBudgetCtx.coordinator.listTasks()).toHaveLength(0);

    // 2. Lead-skipped (near budget) -> 0 GitHub API calls, 0 issues, 0 board moves, 0 Slack posts.
    const leadSkippedCtx = await setupBaseCi({
      ...failingFixture,
      spend: { near: true },
    });
    const leadRes = await leadSkippedCtx.sweep.run();
    expect(leadRes.skipped).toEqual(["acme"]);
    expect(leadRes.baseCiOpened).toBe(0);
    expect(leadRes.baseCiStarted).toBe(0);
    expect(leadSkippedCtx.restCalls).toEqual([]);
    expect(leadSkippedCtx.createdIssues).toHaveLength(0);
    expect(leadSkippedCtx.boardMutations).toHaveLength(0);
    expect(leadSkippedCtx.slackPosts).toHaveLength(0);

    // 3. Full WIP capacity -> 0 GitHub API calls, 0 issues, 0 board moves, 0 Slack posts.
    const wipFullCtx = await setupBaseCi({
      ...failingFixture,
      poolSlots: 1,
    });
    for (const n of [1, 2]) {
      await wipFullCtx.coordinator.createTask({
        source: {
          kind: "github",
          deliveryId: `fill-${n}`,
          context: { owner: "acme", repo: "app", issueNumber: n },
        },
        title: `Existing ${n}`,
        instructions: "work",
        repository: "acme/app",
      });
    }
    const wipRes = await wipFullCtx.sweep.run();
    expect(wipRes.baseCiOpened).toBe(0);
    expect(wipRes.baseCiStarted).toBe(0);
    expect(wipFullCtx.restCalls).toEqual([]);
    expect(wipFullCtx.createdIssues).toHaveLength(0);
    expect(wipFullCtx.boardMutations).toHaveLength(0);
    expect(wipFullCtx.slackPosts).toHaveLength(0);

    // 4. Mid-sweep WIP saturation right before openBaseCiIssue -> 0 POST /issues, 0 board moves, 0 Slack posts, 0 claim leaks.

    const midFlipCtx = await setupBaseCi({
      ...failingFixture,
      poolSlots: 1,
      defaultBranchSha: "sha_mid_flip",
      onOpenIssuesFetched: async (_repository, coordinator) => {
        for (const n of [1, 2]) {
          await coordinator.createTask({
            source: {
              kind: "github",
              deliveryId: `mid-fill-${n}`,
              context: { owner: "acme", repo: "app", issueNumber: n },
            },
            title: `Mid-sweep ${n}`,
            instructions: "work",
            repository: "acme/app",
          });
        }
      },
    });

    const midRes = await midFlipCtx.sweep.run();
    expect(midRes.baseCiOpened).toBe(0);
    expect(midRes.baseCiStarted).toBe(0);
    expect(
      midFlipCtx.restCalls.filter((c) => c.method === "POST"),
    ).toHaveLength(0);
    expect(midFlipCtx.createdIssues).toHaveLength(0);
    expect(midFlipCtx.boardMutations).toHaveLength(0);
    expect(midFlipCtx.slackPosts).toHaveLength(0);
    // Ensure no claimEvent was persisted when blocked before openBaseCiIssue.
    expect(
      await midFlipCtx.coordinator.claimEvent(
        "lead-base-ci",
        "acme/app:sha_mid_flip:lint",
      ),
    ).toBe(true);
  });

  it("opens a new card when a prior marker issue was only a PR", async () => {
    const ctx = await setupBaseCi({
      poolSlots: 1,
      openPulls: [
        { number: 30, head: { sha: "sha30" } },
        { number: 31, head: { sha: "sha31" } },
      ],
      openIssues: [
        {
          number: 99,
          body: "PR mentioning <!-- kado:base-ci:typecheck -->",
          pull_request: {
            url: "https://api.github.com/repos/acme/app/pulls/99",
          },
        },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "typecheck", status: "completed", conclusion: "failure" },
          ],
        },
        sha30: {
          check_runs: [
            { name: "typecheck", status: "completed", conclusion: "failure" },
          ],
        },
        sha31: {
          check_runs: [
            { name: "typecheck", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const res = await ctx.sweep.run();
    expect(res.baseCiOpened).toBe(1);
    expect(res.baseCiStarted).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);
  });

  it("fails soft on Slack delivery failure while keeping the fix issue created and started", async () => {
    const ctx = await setupBaseCi({
      slackThrows: true,
      openPulls: [
        { number: 40, head: { sha: "sha40" } },
        { number: 41, head: { sha: "sha41" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "build", status: "completed", conclusion: "failure" },
          ],
        },
        sha40: {
          check_runs: [
            { name: "build", status: "completed", conclusion: "failure" },
          ],
        },
        sha41: {
          check_runs: [
            { name: "build", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const res = await ctx.sweep.run();
    expect(res.baseCiOpened).toBe(1);
    expect(res.baseCiStarted).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);
    const slackLog = ctx.logs.find(
      (l) => l.msg === "kado.lead_sweep_slack_failed",
    );
    expect(slackLog).toBeDefined();
    expect(JSON.stringify(slackLog)).not.toContain("xoxb-");
  });

  it("fails closed on malformed GitHub API payloads without opening issues", async () => {
    const badPulls = await setupBaseCi({ openPulls: { unexpected: true } });
    await expect(badPulls.sweep.run()).rejects.toThrow(z.ZodError);
    expect(badPulls.createdIssues).toHaveLength(0);

    const badChecks = await setupBaseCi({
      openPulls: [
        { number: 1, head: { sha: "s1" } },
        { number: 2, head: { sha: "s2" } },
      ],
      checkRunsByRef: { main: { unexpected: true } },
    });
    await expect(badChecks.sweep.run()).rejects.toThrow(z.ZodError);
    expect(badChecks.createdIssues).toHaveLength(0);

    const badCommit = await setupBaseCi({
      openPulls: [
        { number: 1, head: { sha: "s1" } },
        { number: 2, head: { sha: "s2" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
      commitInfo: { sha: "" },
    });
    await expect(badCommit.sweep.run()).rejects.toThrow(z.ZodError);
    expect(badCommit.createdIssues).toHaveLength(0);

    const whitespaceCommit = await setupBaseCi({
      openPulls: [
        { number: 1, head: { sha: "s1" } },
        { number: 2, head: { sha: "s2" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
      commitInfo: { sha: "   " },
    });
    await expect(whitespaceCommit.sweep.run()).rejects.toThrow(z.ZodError);
    expect(whitespaceCommit.createdIssues).toHaveLength(0);

    const badIssues = await setupBaseCi({
      openPulls: [
        { number: 1, head: { sha: "s1" } },
        { number: 2, head: { sha: "s2" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        s1: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        s2: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
      openIssues: { items: "not-an-array" },
    });
    await expect(badIssues.sweep.run()).rejects.toThrow(z.ZodError);
    expect(badIssues.createdIssues).toHaveLength(0);
  });

  it("propagates CoordinatorError and 401/403 GitHubError fail-closed through LeadSweep and runLeadSweep", async () => {
    const permCtx = await setupBaseCi({
      openPulls: [
        { number: 1, head: { sha: "s1" } },
        { number: 2, head: { sha: "s2" } },
      ],
      failStatus: {
        "GET /repos/acme/app/pulls?state=open&per_page=100&page=1": 403,
      },
    });
    await expect(runLeadSweep(permCtx.sweep)).rejects.toThrow(GitHubError);

    const unauthCtx = await setupBaseCi({
      failStatus: {
        "GET /repos/acme/app/pulls?state=open&per_page=100&page=1": 401,
      },
    });
    await expect(runLeadSweep(unauthCtx.sweep)).rejects.toThrow(GitHubError);

    const coordCtx = await setupBaseCi({});
    coordCtx.coordinator.listPullRequests = async () => {
      throw new CoordinatorError("bad_request", "dynamo failure");
    };
    await expect(runLeadSweep(coordCtx.sweep)).rejects.toThrow(
      CoordinatorError,
    );
  });

  it("does not create a duplicate task when a racing issues.assigned webhook creates one first", async () => {
    const ctx = await setupBaseCi({
      openPulls: [
        { number: 50, head: { sha: "sha50" } },
        { number: 51, head: { sha: "sha51" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha50: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha51: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
      onIssueCreated: async ({ number, node_id }, coordinator) => {
        await coordinator.createTask({
          source: {
            kind: "github",
            deliveryId: `webhook-assigned-${number}`,
            context: {
              installationId: 1,
              owner: "acme",
              repo: "app",
              issueNumber: number,
              issueNodeId: node_id,
              conversation: `github:${node_id}`,
            },
          },
          title: "Webhook task",
          instructions: "already started by webhook",
          repository: "acme/app",
        });
      },
    });

    const res = await ctx.sweep.run();
    expect(res.baseCiOpened).toBe(1);
    expect(res.baseCiStarted).toBe(0);
    const allTasks = await ctx.coordinator.listTasks();
    expect(allTasks).toHaveLength(1);
    expect(allTasks[0]?.title).toBe("Webhook task");

    // Even if the webhook lands AFTER taskForConversation returns undefined and
    // BEFORE createTask executes, expectConversation without taskId rejects the duplicate.
    const ctxRace = await setupBaseCi({
      openPulls: [
        { number: 52, head: { sha: "sha52" } },
        { number: 53, head: { sha: "sha53" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha52: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha53: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });
    const originalLookup = ctxRace.coordinator.taskForConversation.bind(
      ctxRace.coordinator,
    );
    let raced = false;
    ctxRace.coordinator.taskForConversation = async (name: string) => {
      const found = await originalLookup(name);
      if (!raced && name.startsWith("github:I_fix_") && !found) {
        raced = true;
        await ctxRace.coordinator.createTask({
          source: {
            kind: "github",
            deliveryId: "webhook-mid-race",
            context: {
              installationId: 1,
              owner: "acme",
              repo: "app",
              issueNumber: 101,
              issueNodeId: "I_fix_101",
              conversation: name,
            },
          },
          title: "Mid-race webhook task",
          instructions: "created right before LeadSweep createTask",
          repository: "acme/app",
        });
        return undefined;
      }
      return found;
    };

    const raceRes = await ctxRace.sweep.run();
    expect(raceRes.baseCiOpened).toBe(1);
    expect(raceRes.baseCiStarted).toBe(0);
    const raceTasks = await ctxRace.coordinator.listTasks();
    expect(raceTasks).toHaveLength(1);
    expect(raceTasks[0]?.title).toBe("Mid-race webhook task");
  });

  it("groups simultaneous failing checks on the same (repository, defaultBranchSha) and enforces maxCardsPerSweep", async () => {
    const groupedCtx = await setupBaseCi({
      poolSlots: 2,
      openPulls: [
        { number: 60, head: { sha: "sha60" } },
        { number: 61, head: { sha: "sha61" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "test",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/app/runs/11",
              head_sha: "sha_grouped",
            },
            {
              name: "lint",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/app/runs/12",
              head_sha: "sha_grouped",
            },
          ],
        },
        sha60: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
        sha61: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const groupedRes = await groupedCtx.sweep.run();
    expect(groupedRes.baseCiOpened).toBe(1);
    expect(groupedRes.baseCiStarted).toBe(1);
    expect(groupedCtx.createdIssues).toHaveLength(1);
    expect(groupedCtx.createdIssues[0].title).toContain("`lint`");
    expect(groupedCtx.createdIssues[0].title).toContain("`test`");
    expect(hasBaseCiMarker(groupedCtx.createdIssues[0].body, "lint")).toBe(
      true,
    );
    expect(hasBaseCiMarker(groupedCtx.createdIssues[0].body, "test")).toBe(
      true,
    );
    expect(groupedCtx.createdIssues[0].body).toContain("sha_grouped");

    // Multi-repo sweep with org maxCardsPerSweep: 1 caps opened cards to 1 across repos.

    const cappedCtx = await setupBaseCi({
      boardBaseCi: null,
      orgBaseCi: { enabled: true, maxCardsPerSweep: 1 },
      ...repoFailure("app_sha"),
      extraRepos: {
        "acme/web": repoFailure("web_sha"),
      },
    });
    const cappedRes = await cappedCtx.sweep.run();
    expect(cappedRes.baseCiOpened).toBe(1);
    expect(cappedCtx.createdIssues).toHaveLength(1);
  });

  it("starts both base-CI fix tasks on a 1-slot pool (WIP limit = 2) without double-counting", async () => {
    const ctx = await setupBaseCi({
      poolSlots: 1,
      boardBaseCi: null,
      orgBaseCi: { enabled: true, maxCardsPerSweep: 5 },
      ...repoFailure("app_sha"),
      extraRepos: {
        "acme/web": repoFailure("web_sha"),
        "acme/cli": repoFailure("cli_sha"),
      },
    });

    const res = await ctx.sweep.run();
    // 1-slot pool has WIP limit = 2: first two repos alphabetically (app, cli) open & start, 3rd (web) is stopped by WIP gate.
    expect(res.baseCiOpened).toBe(2);
    expect(res.baseCiStarted).toBe(2);
    expect(ctx.createdIssues).toHaveLength(2);
    expect(await ctx.coordinator.listTasks()).toHaveLength(2);
    expect(ctx.restCalls.some((c) => c.path.includes("/repos/acme/web"))).toBe(
      false,
    );
  });

  it("never re-opens a closed won't-fix issue on the same defaultBranchSha, and opens fresh on a new defaultBranchSha", async () => {
    const ctx = await setupBaseCi({
      defaultBranchSha: "sha_v1",
      openPulls: [
        { number: 70, head: { sha: "pr70" } },
        { number: 71, head: { sha: "pr71" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        pr70: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        pr71: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const first = await ctx.sweep.run();
    expect(first.baseCiOpened).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);
    expect(ctx.createdIssues[0].body).toContain("sha_v1");

    // Simulate a human closing the issue as won't-fix while main is still on sha_v1.
    ctx.openIssuesByRepo.set("acme/app", []);
    const second = await ctx.sweep.run();
    expect(second.baseCiOpened).toBe(0);
    expect(second.baseCiStarted).toBe(0);
    expect(ctx.createdIssues).toHaveLength(1);

    // Advance default branch to a new SHA sha_v2 where the check still fails.
    ctx.fixtures.set("acme/app", {
      ...ctx.fixtures.get("acme/app"),
      defaultBranchSha: "sha_v2",
    });
    const third = await ctx.sweep.run();
    expect(third.baseCiOpened).toBe(1);
    expect(ctx.createdIssues).toHaveLength(2);
    expect(ctx.createdIssues[1].body).toContain("sha_v2");
  });

  it("caps open-PR check-run fan-out to maxOpenPullShas distinct head SHAs and deduplicates shared SHAs", async () => {
    const distinctCtx = await setupBaseCi({
      boardBaseCi: { enabled: true, maxOpenPullShas: 2 },
      openPulls: [
        { number: 1, head: { sha: "sha1" } },
        { number: 2, head: { sha: "sha2" } },
        { number: 3, head: { sha: "sha3" } },
        { number: 4, head: { sha: "sha4" } },
        { number: 5, head: { sha: "sha5" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "test",
              status: "completed",
              conclusion: "failure",
              head_sha: "sha_main_cap",
            },
          ],
        },
        sha1: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha2: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "success" },
          ],
        },
        sha3: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha4: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha5: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const distinctRes = await distinctCtx.sweep.run();
    const prCheckCalls = distinctCtx.restCalls.filter(
      (c) =>
        c.method === "GET" &&
        c.path.includes("/check-runs") &&
        !c.path.includes("/commits/main/"),
    );
    expect(prCheckCalls).toHaveLength(2);
    expect(distinctRes.baseCiOpened).toBe(0);

    // 5 open PRs sharing only 2 distinct SHAs are all counted within maxOpenPullShas: 2.
    const sharedCtx = await setupBaseCi({
      boardBaseCi: { enabled: true, maxOpenPullShas: 2 },
      openPulls: [
        { number: 1, head: { sha: "shared_a" } },
        { number: 2, head: { sha: "shared_a" } },
        { number: 3, head: { sha: "shared_b" } },
        { number: 4, head: { sha: "shared_a" } },
        { number: 5, head: { sha: "shared_b" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            {
              name: "test",
              status: "completed",
              conclusion: "failure",
              head_sha: "sha_main_shared",
            },
          ],
        },
        shared_a: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        shared_b: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const sharedRes = await sharedCtx.sweep.run();
    const sharedCheckCalls = sharedCtx.restCalls.filter(
      (c) =>
        c.method === "GET" &&
        c.path.includes("/check-runs") &&
        !c.path.includes("/commits/main/"),
    );
    expect(sharedCheckCalls).toHaveLength(2);
    expect(sharedRes.baseCiOpened).toBe(1);
    expect(sharedCtx.createdIssues[0].body).toContain("#1");
    expect(sharedCtx.createdIssues[0].body).toContain("#5");
  });

  it("paginates >= 101 open PRs, check-runs, and open issues across pages for detection and dedup", async () => {
    const fillerIssues = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      body: `Unrelated issue ${i + 1}`,
    }));
    const pageTwoLintIssue = {
      number: 101,
      body: "Existing fix\n<!-- kado:base-ci:lint -->",
    };

    const fillerPulls = Array.from({ length: 99 }, (_, i) => ({
      number: i + 2,
      head: { sha: "sha_green" },
    }));
    const allPulls = [
      { number: 1, head: { sha: "sha_fail_1" } },
      ...fillerPulls,
      { number: 101, head: { sha: "sha_fail_2" } },
    ];

    const fillerRuns = Array.from({ length: 100 }, (_, i) => ({
      name: `ok-${i}`,
      status: "completed",
      conclusion: "success",
    }));

    const ctx = await setupBaseCi({
      openPulls: allPulls,
      openIssues: [...fillerIssues, pageTwoLintIssue],
      checkRunsByRef: {
        main: {
          check_runs: [
            ...fillerRuns,
            {
              name: "build",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/app/actions/runs/500",
            },
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
        sha_green: { check_runs: [] },
        sha_fail_1: {
          check_runs: [
            ...fillerRuns,
            { name: "build", status: "completed", conclusion: "failure" },
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
        sha_fail_2: {
          check_runs: [
            ...fillerRuns,
            { name: "build", status: "completed", conclusion: "failure" },
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const res = await ctx.sweep.run();
    // "lint" was deduplicated by issue #101 on page 2; "build" across PR #1 (page 1)
    // and PR #101 (page 2) + main check-run #101 (page 2) was detected and opened.
    expect(res.baseCiOpened).toBe(1);
    expect(res.baseCiStarted).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);
    expect(ctx.createdIssues[0].title).toContain("build");
    expect(ctx.createdIssues[0].body).toContain("#1");
    expect(ctx.createdIssues[0].body).toContain("#101");
  });

  it("releases claimEvent lock when POST /issues fails before creation so the next sweep opens the card", async () => {
    const ctx = await setupBaseCi({
      defaultBranchSha: "sha_release_test",
      failStatus: { "POST /repos/acme/app/issues": 500 },
      openPulls: [
        { number: 80, head: { sha: "sha80" } },
        { number: 81, head: { sha: "sha81" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha80: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha81: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    const first = await ctx.sweep.run();
    expect(first.baseCiOpened).toBe(0);
    expect(ctx.createdIssues).toHaveLength(0);
    expect(
      ctx.logs.some((l) => l.msg === "kado.lead_sweep_base_ci_failed"),
    ).toBe(true);

    delete ctx.failStatus["POST /repos/acme/app/issues"];
    const second = await ctx.sweep.run();
    expect(second.baseCiOpened).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);
    expect(ctx.createdIssues[0].body).toContain("sha_release_test");
  });

  it("deduplicates mixed-case repositories across candidate sources and honors won't-fix claims case-insensitively", async () => {
    const ctx = await setupBaseCi({
      defaultBranchSha: "sha_mixed_case",
      openPulls: [
        { number: 90, head: { sha: "sha90" } },
        { number: 91, head: { sha: "sha91" } },
      ],
      checkRunsByRef: {
        main: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha90: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
        sha91: {
          check_runs: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
    });

    await ctx.coordinator.putPullRequest({
      repository: "Acme/App",
      number: 90,
      taskId: "tsk_mixed_case",
      installationId: 1,
      applied: { sha: "sha90", phase: "failed", at: "2026-12-16T00:00:00Z" },
      lead: {
        sha: "sha90",
        state: "ready",
        at: "2026-12-16T00:00:00Z",
        rounds: 0,
      },
    });
    await ctx.coordinator.putRepository(
      "acme/app",
      RepositorySettings.parse({ baseCi: { enabled: true } }),
    );

    const first = await ctx.sweep.run();
    expect(first.baseCiOpened).toBe(1);
    expect(ctx.createdIssues).toHaveLength(1);
    // Swept only once despite both "Acme/App" (pullRecords) and "acme/app" (listRepositories).
    expect(
      ctx.restCalls.filter(
        (c) =>
          c.method === "GET" &&
          c.path.toLowerCase().includes("/repos/acme/app/pulls?state=open"),
      ),
    ).toHaveLength(1);

    // Close as won't-fix and verify lowercase claim key blocks re-open even for "acme/app".
    ctx.openIssuesByRepo.set("acme/app", []);
    ctx.openIssuesByRepo.set("Acme/App", []);
    expect(
      await ctx.coordinator.claimEvent(
        "lead-base-ci",
        "acme/app:sha_mixed_case:test",
      ),
    ).toBe(false);

    const second = await ctx.sweep.run();
    expect(second.baseCiOpened).toBe(0);
    expect(ctx.createdIssues).toHaveLength(1);
  });
});
