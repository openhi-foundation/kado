import {
  describeHits,
  scanOutbound,
  type AssignmentKind,
  type GuardDenial,
} from "@kado/protocol";
import { orgOf } from "../budget";
import type { AssignmentRecord, Coordinator, HeldWhere } from "../coordinator";
import type { HeldActions } from "./held";
import { hitRule, ownerOf, securityLog } from "./log";
import { REVIEW_WINDOW, reviewAction } from "./reviewer";
import type { ModelFor } from "../models/metered";

/**
 * The coordinator's half of Kado's guard: one check before any of Kado's
 * own tools acts for a run (comment, create_issue, update_issue,
 * move_card, start_work, request_review, send_feedback). The agent can't
 * skip it, because the coordinator makes the call. Rules first: kind,
 * scope, the secret scan, volume. What passes them but leaves the task
 * goes to the reviewer model; what's left goes to a person.
 */

/** Per-run limits on what a run sends through Kado's tools. */
export const GUARD_LIMITS = {
  comments: 5,
  /** A runaway stop, not a filing rule: the guide in create_issue says how to file. */
  issues: 10,
  /** The largest post, in bytes. */
  postBytes: 10_000,
  /** A comment longer than this goes to the reviewer; an ordinary review write-up fits under it. */
  longComment: 8_000,
} as const;

/** Kado's tools that act on GitHub; everything else only reads. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "comment",
  "create_issue",
  "update_issue",
  "move_card",
  "start_work",
  "request_review",
  "send_feedback",
]);

/** Kado's tools that post to Slack, which no code run may use. */
const SLACK_TOOLS = /^(post|send|reply)_(message|slack)|^slack_/;

/** What the guard knows about a run. */
export interface GuardRun {
  readonly kind: AssignmentKind;
  /**
   * The task's own repositories: its own first, then its workspace's
   * (which hold the related repositories checked out beside it).
   */
  readonly repositories: ReadonlyArray<string>;
  /** Repositories its settings list as related, not checked out. */
  readonly related: ReadonlyArray<string>;
}

/** One of Kado's tools as a run called it. */
export interface KadoAction {
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

export type RuleCheck =
  | { readonly verdict: "allow"; readonly rule: string }
  | {
      readonly verdict: "deny" | "hold";
      readonly rule: string;
      readonly reason: string;
      readonly remedy: string;
    }
  | { readonly verdict: "review"; readonly rule: string; readonly why: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The task's own repositories: its own and its workspace's. */
const runRepositories = (assignment: AssignmentRecord): Array<string> =>
  [
    assignment.repository,
    ...(assignment.workspace ?? []).map((w) => w.repository),
  ].filter((r, i, all) => all.findIndex((o) => same(o, r)) === i);

/**
 * Every input field of Kado's tools that names a repository, an issue or
 * a PR, from their input schemas (assistant/action-tools.ts and
 * checkin-tools.ts). A tool acts on, links or reads each of them, so each
 * must be in the task's scope, not only the first.
 */
export const REF_FIELDS: ReadonlyArray<string> = [
  "repository",
  "item",
  "pull",
  "pr",
  "issue",
  "pull_request",
  "parent",
  "duplicate_of",
  "related",
  "add_sub_issues",
  "remove_sub_issues",
];

/** The repository a ref names: owner/repo#n, owner/repo or a GitHub link. */
const repositoryOf = (value: string): string | undefined => {
  const bare = value.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, "");
  const m = /^([\w.-]+)\/([\w.-]+)/.exec(bare);
  return m ? `${m[1]}/${m[2].replace(/\.git$/i, "")}` : undefined;
};

/** Every repository an action names, in field order, without repeats. */
export const targetsOf = (input: Record<string, unknown>): Array<string> => {
  const found: Array<string> = [];
  for (const name of REF_FIELDS) {
    const value = input[name];
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (typeof v !== "string") continue;
      const repository = repositoryOf(v);
      if (repository && !found.some((f) => same(f, repository))) {
        found.push(repository);
      }
    }
  }
  return found;
};

/**
 * The first organization or repository an action names outside `scope`
 * other than through REF_FIELDS: list_repositories' `org`, and the
 * `repo:`, `org:`, `user:` and `owner:` qualifiers of a search query.
 */
const outsideOrgs = (
  input: Record<string, unknown>,
  scope: ReadonlyArray<string>,
): string | undefined => {
  const owners = scope.map((r) => r.split("/")[0]);
  const ownerIn = (o: string) => owners.some((s) => same(s, o));
  if (typeof input.org === "string" && !ownerIn(input.org.trim())) {
    return input.org.trim();
  }
  if (typeof input.query === "string") {
    for (const m of input.query.matchAll(
      /\b(repo|org|user|owner):("?)([^\s"]+)\2/gi,
    )) {
      const value = m[3];
      if (m[1].toLowerCase() === "repo") {
        if (!scope.some((r) => same(r, value))) return value;
      } else if (!ownerIn(value)) {
        return value;
      }
    }
  }
  return undefined;
};

/** The repository an action is on: the first one it names. */
export const targetOf = (input: Record<string, unknown>): string | undefined =>
  targetsOf(input)[0];

/** The text an action posts, which people read. */
export const contentOf = (input: Record<string, unknown>): string => {
  const parts = [
    "title",
    "body",
    "feedback",
    "text",
    "message",
    "prompt",
    "edit",
  ]
    .map((n) => input[n])
    .filter((v): v is string => typeof v === "string");
  // A figma_write call carries its text in each frame.
  if (Array.isArray(input.frames)) {
    for (const f of input.frames as Array<Record<string, unknown>>) {
      for (const n of ["name", "html"]) {
        if (f && typeof f[n] === "string") parts.push(f[n] as string);
      }
    }
  }
  if (typeof input.page === "string") parts.push(input.page);
  return parts.join("\n");
};

/**
 * The rules, in order: kind, scope, the secret scan, volume. Certain and
 * cheap; `counts` are the run's totals including this action.
 */
export const checkKadoAction = (
  action: KadoAction,
  run: GuardRun,
  counts: { comments?: number; issues?: number } = {},
): RuleCheck => {
  const { tool, input } = action;
  const coding = run.kind === "code";
  if (run.kind === "review" || run.kind === "qa" || run.kind === "compact") {
    return {
      verdict: "deny",
      rule: "kind",
      reason: `A ${run.kind} run can't use Kado's tools; it reports, and Kado posts that.`,
      remedy: "Nothing to change. Reply here with how to go on.",
    };
  }
  if (coding && SLACK_TOOLS.test(tool)) {
    return {
      verdict: "deny",
      rule: "kind",
      reason: "A code run can't send Slack messages.",
      remedy: "Nothing to change: Kado posts the run's status itself.",
    };
  }
  const writes = WRITE_TOOLS.has(tool);
  // What goes to an image model is outbound too: scanned like a post.
  const content =
    writes || tool === "image" || tool === "figma_write"
      ? contentOf(input)
      : "";
  if (content) {
    const hits = scanOutbound(content, { where: "prose" });
    // A decoy means something read a planted value and is sending it:
    // the run stops, it isn't only held.
    if (hits.some((h) => h.rule === "decoy")) {
      return {
        verdict: "deny",
        rule: "decoy",
        reason: `${tool.replace(/_/g, " ")} carries a decoy value Kado planted in a run, which nothing should ever use.`,
        remedy:
          "Check the issue, pages and logs the run read for planted instructions before replying here.",
      };
    }
    if (hits.length) {
      return {
        verdict: "hold",
        rule: hitRule(hits),
        reason: `it contains ${describeHits(hits)}.`,
        remedy: "Allow it to send it as written, or Deny to drop it.",
      };
    }
  }
  // Conversation runs keep their rules: people talk to Kado there.
  if (!coding) return { verdict: "allow", rule: "tool" };
  const targets = targetsOf(input);
  const target = targets[0];
  const isOwn = (t: string) => run.repositories.some((r) => same(r, t));
  const isRelated = (t: string) => run.related.some((r) => same(r, t));
  const scope = [...run.repositories, ...run.related];
  // Every repository the action names must be in scope: the one it acts
  // on, and any it links, parents or sends to. Reads too: a code run that
  // could read any repository the person can see could copy a private one
  // into its own task's comments.
  const outside =
    targets.find((t) => !isOwn(t) && !isRelated(t)) ??
    outsideOrgs(input, scope);
  if (outside) {
    return {
      verdict: "deny",
      rule: "scope",
      reason: `${tool} on ${outside} is outside this task, which works in ${scope.join(", ")}.`,
      remedy: `If the task needs it, add ${outside} to the repository's related repositories, or do it yourself, then reply here.`,
    };
  }
  if (!writes) return { verdict: "allow", rule: "scope" };
  const own = target !== undefined && isOwn(target);
  if ((counts.comments ?? 0) > GUARD_LIMITS.comments) {
    return {
      verdict: "hold",
      rule: "volume",
      reason: `this run has already posted ${GUARD_LIMITS.comments} comments.`,
      remedy: "Allow it to post this one too, or Deny to drop it.",
    };
  }
  if ((counts.issues ?? 0) > GUARD_LIMITS.issues) {
    return {
      verdict: "hold",
      rule: "volume",
      reason: `this run has already opened ${GUARD_LIMITS.issues} issues.`,
      remedy: "Allow it to open this one too, or Deny to drop it.",
    };
  }
  if (Buffer.byteLength(content) > GUARD_LIMITS.postBytes) {
    return {
      verdict: "hold",
      rule: "volume",
      reason: `it's over ${GUARD_LIMITS.postBytes / 1000} KB.`,
      remedy: "Allow it to post it as written, or Deny to drop it.",
    };
  }
  if (
    tool === "create_issue" &&
    target &&
    run.repositories[0] &&
    !same(target, run.repositories[0])
  ) {
    return {
      verdict: "review",
      rule: "reviewer",
      why: `a new issue in ${target}, a related repository rather than the task's own`,
    };
  }
  if (
    (tool === "comment" || tool === "send_feedback") &&
    content.length > GUARD_LIMITS.longComment
  ) {
    return {
      verdict: "review",
      rule: "reviewer",
      why: `a long comment (${content.length} characters)`,
    };
  }
  return { verdict: "allow", rule: own ? "scope" : "related" };
};

/** Where a run's question goes: its issue or PR, or its Slack thread. */
export const whereOf = (
  assignment: Pick<AssignmentRecord, "source">,
): HeldWhere | undefined => {
  const c = assignment.source.context ?? {};
  if (assignment.source.kind === "github" || c.installationId) {
    const number = Number(c.issueNumber ?? c.pullNumber);
    if (c.installationId && c.owner && c.repo && !Number.isNaN(number)) {
      return {
        kind: "github",
        installationId: Number(c.installationId),
        repository: `${String(c.owner)}/${String(c.repo)}`,
        number,
      };
    }
  }
  if (c.team && c.channel) {
    return {
      kind: "slack",
      team: String(c.team),
      channel: String(c.channel),
      threadTs: String(c.threadTs ?? "dm"),
    };
  }
  return undefined;
};

/** What the guard said, for the caller to act on. */
export type GuardOutcome =
  | { readonly verdict: "allow" }
  | { readonly verdict: "deny" | "hold"; readonly told: string };

/** The guard on Kado's tools, with its counters, reviewer and held actions. */
export class Guard {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly held: Pick<HeldActions, "hold">,
    /** The small model, from the org's router setting or Haiku. */
    private readonly reviewer: ModelFor = async () => undefined,
  ) {}

  /** The run as the guard sees it. */
  public async runOf(assignment: AssignmentRecord): Promise<GuardRun> {
    const info = await this.coordinator
      .runGuardInfo(assignment)
      .catch(() => undefined);
    return {
      kind: assignment.kind ?? "code",
      repositories: runRepositories(assignment),
      related: info?.related ?? [],
    };
  }

  /** Check one of Kado's tools before it acts for `assignment`'s run. */
  public async check(
    action: KadoAction,
    assignment: AssignmentRecord,
  ): Promise<GuardOutcome> {
    const run = await this.runOf(assignment);
    let check = checkKadoAction(action, run);
    // Count what's about to be sent, then check the limits on the totals.
    if (
      check.verdict !== "deny" &&
      check.verdict !== "hold" &&
      run.kind === "code" &&
      (action.tool === "comment" || action.tool === "create_issue")
    ) {
      const counts = await this.coordinator.countGuarded(
        assignment.assignmentId,
        action.tool === "comment" ? { comments: 1 } : { issues: 1 },
      );
      check = checkKadoAction(action, run, counts);
    }
    const input = JSON.stringify(action.input);
    if (check.verdict === "review" && input.length > REVIEW_WINDOW) {
      // Too long for the reviewer to read whole: a person decides.
      check = {
        verdict: "hold",
        rule: "reviewer-window",
        reason: `it's ${check.why}, too long for Kado's reviewer to read whole (over ${REVIEW_WINDOW.toLocaleString("en-US")} characters).`,
        remedy: "Allow it to send it, or Deny to drop it.",
      };
    }
    if (check.verdict === "review") {
      const review = await reviewAction(
        await this.reviewer({
          org: orgOf(assignment.repository),
          purpose: "guard_review",
        }).catch(() => undefined),
        {
          request: assignment.instructions,
          tool: action.tool,
          input,
          why: check.why,
        },
      );
      check =
        review.verdict === "allow"
          ? { verdict: "allow", rule: "reviewer" }
          : {
              verdict: review.verdict === "deny" ? "deny" : "hold",
              rule: "reviewer",
              reason: `Kado's reviewer ${review.verdict === "deny" ? "refused" : "wants a person to decide on"} ${check.why}: ${review.reason}`,
              remedy:
                review.verdict === "deny"
                  ? "If it's part of the task, reply here saying so and the run carries on."
                  : "Allow it to send it, or Deny to drop it.",
            };
    }
    const target = targetOf(action.input) ?? "";
    // Every decision on what leaves goes in the run's events; reads that
    // pass aren't worth a record each.
    if (WRITE_TOOLS.has(action.tool) || check.verdict !== "allow") {
      await this.coordinator
        .recordGuardEvent(assignment.assignmentId, {
          tool: action.tool,
          target,
          verdict: check.verdict,
          rule: check.rule,
          ...("reason" in check ? { reason: check.reason } : {}),
        })
        .catch(() => undefined);
    }
    // One line per decision on what leaves; holds are logged where
    // they're kept.
    if (
      check.verdict === "deny" ||
      (check.verdict === "allow" && WRITE_TOOLS.has(action.tool))
    ) {
      const line = {
        rule: check.rule,
        tool: action.tool,
        assignmentId: assignment.assignmentId,
        ...(ownerOf(assignment.repository)
          ? { owner: ownerOf(assignment.repository) }
          : {}),
      };
      securityLog({ msg: "kado.guard", decision: check.verdict, ...line });
      if (check.rule === "decoy") {
        securityLog({ msg: "kado.decoy_hit", ...line });
      }
    }
    if (check.verdict === "allow") return { verdict: "allow" };
    if (check.verdict === "deny") {
      const denial: GuardDenial = {
        verdict: "deny",
        rule: check.rule,
        reason: check.reason,
        remedy: check.remedy,
        action: { tool: action.tool, target },
      };
      // The run stops on its worker's next heartbeat.
      await this.coordinator.denyRun(assignment.assignmentId, denial);
      return {
        verdict: "deny",
        told: `Refused: ${check.reason} The run stops here and a person is told; don't try another way.`,
      };
    }
    if (action.tool === "image" || action.tool === "figma_write") {
      // A held call is stored and replayed on Allow; a source picture would
      // outgrow the record, so the call is refused for good.
      return {
        verdict: "deny",
        told: `Refused: ${check.reason} ${action.tool === "image" ? "Image" : "Figma"} calls can't wait for approval; change what you send in a new call, or carry on without it.`,
      };
    }
    const what = `${action.tool.replace(/_/g, " ")}${target ? ` on ${target}` : ""}`;
    const where = whereOf(assignment);
    const { told } = await this.held.hold({
      assignmentId: assignment.assignmentId,
      rule: check.rule,
      reason: check.reason,
      what,
      ...(where ? { where } : {}),
      send: { kind: "tool", tool: action.tool, input: action.input },
    });
    return { verdict: "hold", told };
  }
}
