import { LEAD_INSTRUCTIONS } from "@kado/protocol";
import { z } from "zod";
import type { ChatModel } from "./assistant/model";
import type { OrgMemoryProvider } from "./memory-provider";
import { usageOf } from "./models/pricing";

/**
 * The Lead: the role that answers a worker's question or stop, reads a PR
 * the way a reviewer would before a person is asked, and unsticks work that
 * gave up. Its judgement is the role's markdown instructions; this file is
 * the plumbing around it: what it's shown, what it may answer with, what
 * gets recorded, and what it costs.
 */

/** Why the Lead did nothing, or less. */
export type LeadSkip =
  /** It has used its share of the monthly cap. */
  | "budget"
  /** It is near its share: it answers, and leaves reading PRs and sweeps. */
  | "near_budget"
  /** The installation has no model for it. */
  | "no_model"
  /** The stop is a planted-instruction alarm: never the Lead's to answer. */
  | "decoy"
  /** The same stop came again: the first answer didn't work. */
  | "repeat"
  /** The model failed. */
  | "error"
  /** The model service turned the request away for load or rate. */
  | "throttle"
  /** The model took too long. */
  | "timeout"
  /** The model's reply couldn't be read. */
  | "invalid_reply";

/** What the Lead is told when a worker asks a question or the guard stops it. */
export interface LeadStop {
  readonly owner: string;
  readonly repository: string;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly kind: "question" | "guard_stop";
  /** The question, or what the guard refused and why. */
  readonly question: string;
  /** For a guard stop: the rule. */
  readonly rule?: string;
  /** The same rule stopped this task before. */
  readonly repeat?: boolean;
  /** The card's text and the thread so far. */
  readonly card?: string;
  readonly thread?: string;
  /** Where it happened, as a link, to cite in the recorded decision. */
  readonly link?: string;
}

export type LeadStopResult =
  | {
      readonly outcome: "answered";
      readonly answer: string;
      /** The decision as recorded in memory. */
      readonly decision: string;
    }
  | {
      readonly outcome: "escalate";
      readonly reason: string;
      /** For taste: options to pick from, with a recommendation. */
      readonly options: ReadonlyArray<string>;
      readonly recommendation?: string;
    }
  | { readonly outcome: "skipped"; readonly why: LeadSkip };

/** What the Lead is told when a worker gave up. */
export interface LeadGaveUp {
  readonly owner: string;
  readonly repository: string;
  readonly taskId: string;
  readonly assignmentId: string;
  /** What the run said when it stopped. */
  readonly summary: string;
  readonly card?: string;
  readonly thread?: string;
  /** How many times the Lead already restarted it. */
  readonly restarts: number;
  /** A Sr Engineer already ran it (or was told to). */
  readonly senior: boolean;
}

export type LeadGaveUpResult =
  | {
      readonly action: "retry" | "senior";
      /** What to try differently, added to the next run's instructions. */
      readonly hint: string;
      readonly cause: string;
    }
  | {
      readonly action: "escalate";
      readonly reason: string;
      readonly cause: string;
    }
  | {
      readonly action: "skipped";
      readonly why: LeadSkip;
      readonly cause: string;
    };

/** The items a PR must meet before a person is asked. */
export const PULL_CHECKLIST = [
  "requirements",
  "threads",
  "ci",
  "conflicts",
  "description",
  "adversarial",
] as const;
export type ChecklistItem = (typeof PULL_CHECKLIST)[number];

const CHECKLIST_TEXT: Record<ChecklistItem, string> = {
  requirements: "the card's requirements, ADRs and conventions are met",
  threads:
    "every review thread is answered, and a person's review outranks an automated reviewer's",
  ci: "CI and the automated reviewer are green, and the full suite ran",
  conflicts: "there are no conflicts",
  description: "the description is current",
  adversarial:
    "an adversarial read for bugs and security holes found nothing open",
};

/** What the Lead is shown of a PR. */
export interface LeadPull {
  readonly owner: string;
  readonly repository: string;
  readonly number: number;
  readonly sha: string;
  readonly title: string;
  readonly description: string;
  /** The card the PR closes. */
  readonly card?: string;
  readonly diff: string;
  /** Reviews and comments, oldest first, with who posted each. */
  readonly threads: string;
  /** Each check and its result. */
  readonly checks: string;
  /** What code knows for certain; the Lead can't overrule it. */
  readonly facts: {
    /** Every required check ran and passed. */
    readonly ci: boolean;
    readonly conflicts: boolean;
  };
}

export type LeadPullResult =
  | {
      /** The checklist is met. */
      readonly state: "ready";
      readonly note: string;
    }
  | {
      /** Something is open: back to the worker. */
      readonly state: "findings";
      readonly findings: ReadonlyArray<string>;
      readonly note: string;
    }
  | {
      /** What's left is a person's call; they see the PR with the question. */
      readonly state: "escalate";
      readonly note: string;
    }
  | {
      /** The Lead did less; a person checks it in full. */
      readonly state: "skipped";
      readonly why: LeadSkip;
      readonly note: string;
      /** The concrete cause when it errored, for the log. */
      readonly reason?: string;
    };

/** The Lead's note for a PR it didn't read. */
export const skippedNote = (why: LeadSkip): string => {
  if (why === "budget" || why === "near_budget") {
    return "I didn't read this PR: I'm at my share of the organization's monthly budget, so I do less now. Please check it in full.";
  }
  // Fixed wording per kind: never the raw error, which can carry credentials.
  const cause: Record<Exclude<LeadSkip, "budget" | "near_budget">, string> = {
    no_model: "no model is configured for this organization",
    throttle: "the model service throttled the request",
    timeout: "the model timed out",
    invalid_reply: "the model's reply wasn't in a form I could read",
    error: "the model returned an error",
    decoy:
      "a planted-instruction alarm stopped it, which a person has to look at",
    repeat: "the same stop came again, so my first answer didn't work",
  };
  return `I couldn't read this PR: ${cause[why]}. Please check it in full.`;
};

/** The skip kind for a failed model call, from its error alone. */
export const skipOfError = (error: unknown): LeadSkip => {
  const text = error instanceof Error ? `${error.name} ${error.message}` : "";
  if (/throttl|rate.?limit|too many requests|\b429\b/i.test(text)) {
    return "throttle";
  }
  if (/time.?d? ?out|etimedout|abort/i.test(text)) return "timeout";
  return "error";
};

const SHOWN_CHARS = 60_000;
const clip = (text: string | undefined, max = SHOWN_CHARS): string =>
  !text
    ? ""
    : text.length > max
      ? `${text.slice(0, max)}\n[Truncated: showing first ${max} of ${text.length} characters — partial input]`
      : text;

const textOf = (message: { content: ReadonlyArray<object> }): string =>
  message.content
    .flatMap((b) => ("text" in b ? [String(b.text)] : []))
    .join("");

/**
 * Every balanced `{...}` span in the text, tried from each `{`, skipping
 * braces inside strings. Starting afresh at each `{` means an unmatched brace
 * or quote in the prose before the JSON can't hide it.
 */
const objectSpans = (raw: string): Array<string> => {
  const spans: Array<string> = [];
  for (
    let start = raw.indexOf("{");
    start >= 0;
    start = raw.indexOf("{", start + 1)
  ) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const c = raw[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      } else if (c === "{") {
        depth++;
      } else if (c === "}") {
        depth--;
        if (depth === 0) {
          spans.push(raw.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return spans;
};

const ReplyObject = z.record(z.string(), z.unknown());

/** The reply's JSON object, wherever prose around it puts it: the longest that parses. */
const jsonOf = (raw: string): Record<string, unknown> | undefined => {
  let best: Record<string, unknown> | undefined;
  let bestLength = 0;
  for (const span of objectSpans(raw)) {
    if (span.length <= bestLength) continue;
    try {
      const parsed = ReplyObject.safeParse(JSON.parse(span));
      if (parsed.success) {
        best = parsed.data;
        bestLength = span.length;
      }
    } catch {
      // Prose that happens to hold braces.
    }
  }
  return best;
};

const str = (value: unknown, max = 2000): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const strings = (value: unknown, max = 8): Array<string> =>
  Array.isArray(value)
    ? value
        .map((v) => str(v, 600))
        .filter(Boolean)
        .slice(0, max)
    : [];

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");

/** A short kebab-case subject for a decision. */
export const subjectOf = (text: string): string => slug(text) || "decision";

/** A stall's kind as a short key, for counting repeats. */
export const stallKey = (text: string): string => slug(text) || "unknown";

/** How many times the same kind of stall repeats before a card is filed. */
export const STALL_CARD_AT = 3;

/** The most times the Lead restarts one task's work. */
export const MAX_LEAD_RESTARTS = 2;

/** The most times the Lead sends one PR's findings back before a person looks. */
export const MAX_LEAD_ROUNDS = 3;

export interface LeadDeps {
  readonly coordinator: {
    leadSpend(owner: string): Promise<{
      readonly near: boolean;
      readonly over: boolean;
    }>;
    countLeadCall(
      org: string,
      usage: ReturnType<typeof usageOf>,
    ): Promise<void>;
    countLeadStall(owner: string, kind: string): Promise<number>;
    claimEvent(kind: string, id: string): Promise<boolean>;
  };
  readonly memory: Pick<OrgMemoryProvider, "publish" | "render">;
  /** The large model, or none. */
  readonly model: (owner: string) => Promise<ChatModel | undefined>;
  /** The organization's Lead role instructions (its own, else the built-in). */
  readonly instructions: (owner: string) => Promise<string>;
  /** Files one card to fix a repeated stall; returns its link. */
  readonly fileCard?: (card: {
    readonly owner: string;
    readonly repository: string;
    readonly title: string;
    readonly body: string;
  }) => Promise<string | undefined>;
  readonly log?: (line: Record<string, unknown>) => void;
  /** Waits between model retries; tests pass a no-op. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Waits before each retry of a failed model call, so at most two retries. */
const MODEL_RETRY_BACKOFF_MS = [500, 2000] as const;

const TRANSIENT_NAMES = new Set([
  "ThrottlingException",
  "TooManyRequestsException",
  "ModelTimeoutException",
  "ModelNotReadyException",
  "ServiceUnavailableException",
  "InternalServerException",
  "TimeoutError",
  "RequestTimeout",
]);
const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/** Throttling, timeouts, 5xx and network errors; access and validation errors are not. */
const isTransient = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const e = error as {
    name?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
    $retryable?: unknown;
  };
  const status = e.$metadata?.httpStatusCode;
  return (
    TRANSIENT_NAMES.has(e.name ?? "") ||
    TRANSIENT_CODES.has(e.code ?? "") ||
    status === 429 ||
    (status !== undefined && status >= 500 && status !== 501) ||
    Boolean(e.$retryable)
  );
};

const REPAIR_SUFFIX = `

Your previous reply could not be parsed. Reply again with the JSON object only, in exactly the format above: no prose, no code fence.`;

const STOP_FORMAT = `Reply with JSON only:
{"decision": "answer" | "escalate",
 "answer": "what to tell the worker, when the answer is in the repository, the thread, the card, memory or the conventions",
 "record": "the decision in one sentence, so it isn't asked twice",
 "reason": "when you escalate: what needs a person's authority or taste",
 "options": ["Option A: ...", "Option B: ..."],
 "recommendation": "which option you'd pick, and why"}
Answer only when the answer is there; never invent one. A taste call is escalated as two or three options to pick from, never an open question. You never relax a security rule, so a guard stop is answered with a different approach, or escalated.`;

const GAVE_UP_FORMAT = `Reply with JSON only:
{"action": "retry" | "senior" | "escalate",
 "cause": "the cause in a few words, the same words each time it happens, such as 'tool missing on the runner'",
 "hint": "for retry or senior: what to do differently",
 "reason": "for escalate: why a person is needed"}
"retry" runs the task again with your hint, "senior" hands it to a bigger role, "escalate" asks a person. Fix the cause when it is in your reach; never raise a budget, change roles or relax a security rule.`;

const PULL_FORMAT = `Reply with JSON only:
{"checklist": {${PULL_CHECKLIST.map((k) => `"${k}": {"ok": true | false, "detail": "..."}`).join(", ")}},
 "findings": ["each open problem the worker must fix, specific and actionable"],
 "escalate": "a question only a person can decide, or empty",
 "note": "two or three lines for the person who signs off: what you checked, and what you could not"}
The checklist is: ${PULL_CHECKLIST.map((k) => `${k} (${CHECKLIST_TEXT[k]})`).join("; ")}. Mark an item ok only when you checked it. Read the diff adversarially for bugs and security holes.`;

export class Lead {
  public constructor(private readonly deps: LeadDeps) {}

  private log(line: Record<string, unknown>) {
    (this.deps.log ?? ((l) => console.log(JSON.stringify(l))))(line);
  }

  /**
   * What the Lead may do now: its model, or why it can't. Near its share it
   * still answers (cheap), and leaves what's `deep`: reading PRs, sweeps.
   */
  public async ready(
    owner: string,
    deep: boolean,
  ): Promise<{ model: ChatModel } | { skip: LeadSkip }> {
    const spend = await this.deps.coordinator.leadSpend(owner);
    if (spend.over) return { skip: "budget" };
    if (spend.near && deep) return { skip: "near_budget" };
    const model = await this.deps.model(owner);
    return model ? { model } : { skip: "no_model" };
  }

  /** One call, counted against the Lead's share. */
  private async ask(
    owner: string,
    model: ChatModel,
    format: string,
    content: string,
  ): Promise<Record<string, unknown> | undefined> {
    const instructions = await this.deps.instructions(owner);
    const reply = await model.converse({
      system: `${instructions || LEAD_INSTRUCTIONS}\n\n${format}`,
      messages: [{ role: "user", content: [{ text: content }] }],
      tools: [],
    });
    if (reply.usage) {
      await this.deps.coordinator
        .countLeadCall(owner, usageOf(model.modelId, reply.usage))
        .catch((error: unknown) =>
          this.log({
            msg: "kado.lead_spend_failed",
            owner,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    }
    return jsonOf(textOf(reply.message));
  }

  /** Ask, retrying a transient model error with backoff before giving up. */
  private async askWithRetry(
    owner: string,
    model: ChatModel,
    format: string,
    content: string,
  ): Promise<Record<string, unknown> | undefined> {
    const sleep =
      this.deps.sleep ??
      ((ms) =>
        new Promise((r) => {
          setTimeout(r, ms);
        }));
    for (let retry = 0; ; retry++) {
      try {
        return await this.ask(owner, model, format, content);
      } catch (error) {
        if (retry >= MODEL_RETRY_BACKOFF_MS.length || !isTransient(error)) {
          throw error;
        }
        this.log({
          msg: "kado.lead_retry",
          owner,
          retry: retry + 1,
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(MODEL_RETRY_BACKOFF_MS[retry]);
      }
    }
  }

  private async memoryOf(owner: string, repository: string): Promise<string> {
    return clip(
      await this.deps.memory.render(owner, repository).catch(() => ""),
      12_000,
    );
  }

  /**
   * A worker's question, or a guard stop: answer it from what's known, and
   * record the answer as a decision. Whatever needs a person comes back as
   * options to pick from. Doesn't deliver the answer; the caller does.
   */
  public async decide(stop: LeadStop): Promise<LeadStopResult> {
    // A planted-instruction alarm isn't a question to reason out.
    if (stop.rule === "decoy") return { outcome: "skipped", why: "decoy" };
    if (stop.repeat) return { outcome: "skipped", why: "repeat" };
    try {
      const ready = await this.ready(stop.owner, false);
      if ("skip" in ready) return { outcome: "skipped", why: ready.skip };
      const json = await this.ask(
        stop.owner,
        ready.model,
        STOP_FORMAT,
        [
          `## ${stop.kind === "guard_stop" ? `A guard stop (rule: ${stop.rule ?? "unknown"})` : "A worker's question"} in ${stop.repository}`,
          clip(stop.question, 4000),
          "",
          "## The card",
          clip(stop.card, 12_000) || "(none)",
          "",
          "## The thread so far",
          clip(stop.thread, 20_000) || "(none)",
          "",
          "## What the organization has decided and its conventions",
          (await this.memoryOf(stop.owner, stop.repository)) || "(nothing)",
        ].join("\n"),
      );
      if (!json) return { outcome: "skipped", why: "error" };
      const answer = str(json.answer, 4000);
      if (json.decision === "answer" && answer) {
        const decision = str(json.record, 500) || answer.slice(0, 500);
        await this.record(stop, decision);
        return { outcome: "answered", answer, decision };
      }
      const recommendation = str(json.recommendation, 600);
      return {
        outcome: "escalate",
        reason: str(json.reason, 1000) || "This needs a person's call.",
        options: strings(json.options, 4),
        ...(recommendation ? { recommendation } : {}),
      };
    } catch (error) {
      this.log({
        msg: "kado.lead_failed",
        trigger: stop.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      return { outcome: "skipped", why: "error" };
    }
  }

  /** The answer, as a decision in the organization's memory. Once per run. */
  private async record(stop: LeadStop, decision: string) {
    try {
      await this.deps.memory.publish(
        stop.owner,
        stop.repository,
        {
          kind: "decision",
          subject: subjectOf(decision),
          text: decision,
          ...(stop.link ? { said: stop.link } : {}),
          run: stop.assignmentId,
        },
        `lead:${stop.assignmentId}:${stop.kind}`,
      );
    } catch (error) {
      // The worker still gets its answer.
      this.log({
        msg: "kado.lead_record_failed",
        owner: stop.owner,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A worker gave up. The Lead finds the cause and picks: try again with
   * another approach, hand it to a bigger role, or a person. The same cause
   * repeating files one card to fix it.
   */
  public async gaveUp(input: LeadGaveUp): Promise<LeadGaveUpResult> {
    try {
      const ready = await this.ready(input.owner, true);
      if ("skip" in ready) {
        return { action: "skipped", why: ready.skip, cause: "unknown" };
      }
      const json = await this.ask(
        input.owner,
        ready.model,
        GAVE_UP_FORMAT,
        [
          `## A worker gave up in ${input.repository}`,
          clip(input.summary, 6000),
          "",
          `The Lead already restarted it ${input.restarts} time(s)${input.senior ? "; a Sr Engineer already ran it" : ""}.`,
          "",
          "## The card",
          clip(input.card, 12_000) || "(none)",
          "",
          "## The thread so far",
          clip(input.thread, 12_000) || "(none)",
          "",
          "## What the organization has decided and its conventions",
          (await this.memoryOf(input.owner, input.repository)) || "(nothing)",
        ].join("\n"),
      );
      if (!json) return { action: "skipped", why: "error", cause: "unknown" };
      const cause = stallKey(str(json.cause, 100) || "unknown");
      await this.countStall(input, `gave_up:${cause}`, input.summary);
      const hint = str(json.hint, 2000);
      const action = json.action;
      // Restarts are limited: past them, a person looks.
      if (
        (action === "retry" || action === "senior") &&
        hint &&
        input.restarts < MAX_LEAD_RESTARTS &&
        !(action === "senior" && input.senior)
      ) {
        return { action, hint, cause };
      }
      return {
        action: "escalate",
        reason:
          str(json.reason, 1000) ||
          (input.restarts >= MAX_LEAD_RESTARTS
            ? "It still failed after the Lead restarted it."
            : "This needs a person."),
        cause,
      };
    } catch (error) {
      this.log({
        msg: "kado.lead_failed",
        trigger: "gave_up",
        error: error instanceof Error ? error.message : String(error),
      });
      return { action: "skipped", why: "error", cause: "unknown" };
    }
  }

  /**
   * Count one more stall of a kind; the third this month files one card to
   * fix the cause, once. A guard stop that isn't answered and a run that
   * gave up both count.
   */
  public async countStall(
    where: Pick<LeadGaveUp, "owner" | "repository" | "taskId">,
    kind: string,
    example: string,
  ): Promise<void> {
    const count = await this.deps.coordinator
      .countLeadStall(where.owner, kind)
      .catch(() => 0);
    if (count < STALL_CARD_AT || !this.deps.fileCard) return;
    const month = new Date().toISOString().slice(0, 7);
    if (
      !(await this.deps.coordinator.claimEvent(
        "lead-stall-card",
        `${where.owner}:${month}:${kind}`,
      ))
    ) {
      return;
    }
    try {
      const link = await this.deps.fileCard({
        owner: where.owner,
        repository: where.repository,
        title: `Fix a repeated stall: ${kind.replace(/[:-]/g, " ")}`,
        body: [
          `Kado's Lead has seen the same kind of stall ${count} times this month: \`${kind}\`.`,
          "",
          "Fixing the cause once is cheaper than unsticking each run. The latest one:",
          "",
          `> ${clip(example, 600).replace(/\n/g, "\n> ")}`,
        ].join("\n"),
      });
      this.log({ msg: "kado.lead_stall_card", owner: where.owner, kind, link });
    } catch (error) {
      this.log({
        msg: "kado.lead_stall_card_failed",
        owner: where.owner,
        kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Read a PR the way a reviewer would. It's ready for a person only when
   * every item of the checklist is met; what code knows (checks, conflicts)
   * can't be overruled by the model.
   */
  public async review(pull: LeadPull): Promise<LeadPullResult> {
    try {
      const ready = await this.ready(pull.owner, true);
      if ("skip" in ready) {
        return {
          state: "skipped",
          why: ready.skip,
          note: skippedNote(ready.skip),
        };
      }
      const content = [
        `## ${pull.repository}#${pull.number}: ${pull.title}`,
        "",
        "## The card",
        clip(pull.card, 12_000) || "(none)",
        "",
        "## The PR description",
        clip(pull.description, 8000) || "(empty)",
        "",
        "## Reviews and comments, oldest first",
        clip(pull.threads, 20_000) || "(none)",
        "",
        "## Checks",
        clip(pull.checks, 6000) || "(none)",
        "",
        "## What the organization has decided and its conventions",
        (await this.memoryOf(pull.owner, pull.repository)) || "(nothing)",
        "",
        pull.diff && pull.diff.length > SHOWN_CHARS
          ? "## The diff (PARTIAL — truncated, do NOT approve unseen code as complete)"
          : "## The diff",
        clip(pull.diff, SHOWN_CHARS) || "(empty)",
      ].join("\n");
      let json = await this.askWithRetry(
        pull.owner,
        ready.model,
        PULL_FORMAT,
        content,
      );
      // One strict JSON-only repair attempt before the fallback comment, when
      // there is no JSON or it lacks the checklist object.
      if (!hasChecklist(json)) {
        json = await this.askWithRetry(
          pull.owner,
          ready.model,
          PULL_FORMAT,
          content + REPAIR_SUFFIX,
        );
      }
      if (!hasChecklist(json)) {
        const reason = "the reply had no JSON object I could parse";
        this.log({
          msg: "kado.lead_failed",
          trigger: "pr",
          pr: `${pull.repository}#${pull.number}`,
          error: reason,
        });
        return {
          state: "skipped",
          why: "invalid_reply",
          note: skippedNote("invalid_reply"),
          reason,
        };
      }
      return verdictOf(json, pull);
    } catch (error) {
      this.log({
        msg: "kado.lead_failed",
        trigger: "pr",
        pr: `${pull.repository}#${pull.number}`,
        error: error instanceof Error ? error.message : String(error),
      });
      const why = skipOfError(error);
      return {
        state: "skipped",
        why,
        note: skippedNote(why),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

/** Whether a parsed reply has the checklist object a verdict needs. */
const hasChecklist = (
  json: Record<string, unknown> | undefined,
): json is Record<string, unknown> =>
  typeof json?.checklist === "object" &&
  json.checklist !== null &&
  !Array.isArray(json.checklist);

/** The Lead's reading of a PR as a verdict; ready only when every item is met. */
export const verdictOf = (
  json: Record<string, unknown>,
  pull: Pick<LeadPull, "facts">,
): LeadPullResult => {
  const list = (json.checklist ?? {}) as Record<
    string,
    { ok?: unknown; detail?: unknown } | undefined
  >;
  const failed: Array<string> = [];
  const lines: Array<string> = [];
  for (const item of PULL_CHECKLIST) {
    const entry = list[item];
    const code =
      item === "ci"
        ? pull.facts.ci
        : item === "conflicts"
          ? !pull.facts.conflicts
          : true;
    const ok = code && entry?.ok === true;
    const detail = str(entry?.detail, 300);
    lines.push(
      `- ${ok ? "met" : "OPEN"}: ${CHECKLIST_TEXT[item]}${detail ? ` (${detail})` : ""}`,
    );
    if (!ok) {
      failed.push(
        !code
          ? item === "ci"
            ? "CI isn't green, or a required check or the full suite didn't run."
            : "The PR conflicts with its base branch."
          : detail || `Not checked: ${CHECKLIST_TEXT[item]}.`,
      );
    }
  }
  const note = [str(json.note, 1500), "", ...lines].join("\n").trim();
  const findings = strings(json.findings, 12);
  const question = str(json.escalate, 1000);
  if (!failed.length && !findings.length) {
    return {
      state: "ready",
      note: question ? `${note}\n\nNeeds your call: ${question}` : note,
    };
  }
  // Red CI or a conflict is never a person's call to wave through.
  if (question && !findings.length && pull.facts.ci && !pull.facts.conflicts) {
    return {
      state: "escalate",
      note: `${note}\n\nNeeds your call: ${question}`,
    };
  }
  return {
    state: "findings",
    findings: findings.length ? findings : failed,
    note,
  };
};
