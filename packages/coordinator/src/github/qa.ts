import {
  MAX_QA_STEPS,
  redact,
  waitForDeployment,
  type DeploymentView,
  type WaitOptions,
  type QaPlan,
  JsonValue,
  type RepositorySettings,
  type SecretMetadata,
} from "@kado/protocol";
import { z } from "zod";
import type {
  Coordinator,
  CreateTaskInput,
  StoredAttachment,
} from "../coordinator";
import { describe as describeNote } from "../memory";
import type { OrgMemoryProvider } from "../memory-provider";
import type { PostedScreenshot } from "../screenshots";
import type { SecretStore } from "../secrets";
import type { GitHubApp } from "./app";
import type { TestingEntry } from "./boards";
import { jsonBlocksOf, pullFiles, type RepoGet } from "./reviews";

/**
 * "test this", "can you QA this?", "please qa it" once Kado's name is out.
 * "test" alone starts too many requests for work ("test the parser and fix
 * it"), so it counts only when it's about this.
 */
export const QA =
  /^\s*(?:(?:can|could)\s+you\s+|please\s+)?(?:qa(?:\s+(?:this|it|that))?|test\s+(?:this|it|that))(?:\s+(?:on|in|only\s+in|using|with|please)\b|\s*(?:$|[.!?,:\n\r]))/i;

const QA_PREFIX =
  /^\s*(?:@[\w-]+\s+)?(?:(?:can|could)\s+you\s+|please\s+)?(?:qa(?:\s+(?:this|it|that))?|test\s+(?:this|it|that))(?:\s+please)?[\s.!?,:-]*/i;

/**
 * The numbered steps and notes in what someone asked, such as a comment saying
 * "@kado qa this only in Safari" and "1. Open the Default workspace", as a QA
 * plan. Strips only the leading QA request phrase so trailing constraints stay
 * in `notes`. Undefined when there are neither steps nor notes.
 */
export const qaPlanOf = (text: string): QaPlan | undefined => {
  const steps: Array<string> = [];
  const rest: Array<string> = [];
  let inStep = false;
  for (const line of text.split("\n")) {
    const numbered = /^\s*\d{1,2}[.)]\s+(\S.*)$/.exec(line);
    if (numbered) {
      steps.push(numbered[1].trim());
      inStep = true;
    } else if (inStep && /^\s+\S/.test(line) && steps.length) {
      steps[steps.length - 1] += ` ${line.trim()}`;
    } else {
      inStep = false;
      if (line.trim()) rest.push(line.trim());
    }
  }
  // Strip only the leading QA trigger phrase so trailing constraints stay.
  if (rest.length) {
    const cleaned = rest[0].replace(/^@[\w-]+\s*/, "");
    if (QA.test(cleaned)) {
      const remainder = cleaned.replace(QA_PREFIX, "").trim();
      if (remainder) {
        rest[0] = remainder;
      } else {
        rest.shift();
      }
    }
  }
  const notes = rest.join("\n").trim().slice(0, 5_000);
  if (!steps.length && !notes) return undefined;
  return {
    steps: steps.slice(0, MAX_QA_STEPS).map((s) => s.slice(0, 2_000)),
    ...(notes ? { notes } : {}),
  };
};

/** Merged PRs a QA task describes, at most, and files listed per PR. */
const MAX_PULLS = 5;
const MAX_FILES = 40;
/** Recent comments people left on the issue, at most. */
const MAX_COMMENTS = 10;

interface IssueItem {
  readonly node_id?: string;
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly html_url: string;
  readonly pull_request?: unknown;
}

interface PullItem {
  readonly number: number;
  readonly title: string;
  readonly html_url: string;
  readonly merged_at?: string | null;
  readonly merge_commit_sha?: string | null;
  readonly base?: { ref: string };
  readonly head?: { ref: string };
}

interface CardPull {
  readonly number: number;
  readonly merged?: boolean;
  readonly repository?: { nameWithOwner: string };
}

interface CardIssue {
  readonly number?: number;
  readonly repository?: { nameWithOwner: string };
  readonly assignees?: { nodes?: Array<{ login: string } | null> };
  readonly closedByPullRequestsReferences?: {
    nodes?: Array<CardPull | null>;
  };
  readonly timelineItems?: {
    nodes?: Array<{ source?: CardPull | null } | null>;
  };
}

/** An issue card's repository, assignees and the PRs closing or linked to it. */
const CARD_ISSUE = `query($id: ID!) {
  node(id: $id) {
    ... on Issue {
      number
      repository { nameWithOwner }
      assignees(first: 5) { nodes { login } }
      closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
        nodes { number merged repository { nameWithOwner } }
      }
      timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
        nodes {
          ... on CrossReferencedEvent {
            source { ... on PullRequest { number merged repository { nameWithOwner } } }
          }
        }
      }
    }
  }
}`;

/** Website content directories where Markdown/MDX renders live pages. */
const WEB_CONTENT_PATH = /(^|\/)(web|site|sites|pages|app|content)\//i;

/**
 * Files that can't change what QA sees: internal docs, CI configuration, and
 * tests. MDX files and website content directories remain testable so site
 * changes (such as web/content/index.mdx) are not skipped.
 */
export const untestable = (path: string): boolean => {
  if (/\.mdx$/i.test(path)) return false;
  if (WEB_CONTENT_PATH.test(path) && /\.md$/i.test(path)) return false;
  return (
    /(^|\/)(docs?|tests?|__tests__|specs?|e2e|\.github|\.circleci)\//i.test(
      path,
    ) ||
    /\.(md|rst|txt)$/i.test(path) ||
    /(^|\/)(README|LICENSE|CHANGELOG|CODEOWNERS)[^/]*$/i.test(path) ||
    /\.(spec|test)\.[cm]?[jt]sx?$/i.test(path) ||
    /(^|\/)(\.gitlab-ci\.yml|\.travis\.yml|Jenkinsfile)$/.test(path)
  );
};

interface TimelineEvent {
  readonly event?: string;
  readonly source?: {
    readonly issue?: {
      readonly number: number;
      readonly html_url?: string;
      readonly pull_request?: { merged_at?: string | null } | null;
      readonly repository?: { full_name?: string };
    };
  };
}

/**
 * What the repository declares for QA beyond the browser: non-UI targets,
 * setup commands, and where synthetic test data may be written. Absent
 * settings say so, so the agent doesn't write anywhere unlisted.
 */
export const qaTargetLines = (
  settings: RepositorySettings["qa"] | undefined,
): Array<string> => {
  const targets = settings?.targets ?? [];
  const setup = settings?.setup ?? [];
  const fixtures = settings?.fixtureOrigins ?? [];
  return [
    ...(targets.length
      ? [
          "Configured targets:",
          ...targets.map(
            (t) =>
              `- ${t.name} (${t.kind}): ${t.origin ?? t.command ?? "see the repository's docs"}${t.description ? `. ${t.description}` : ""}`,
          ),
        ]
      : ["No non-UI targets are configured."]),
    ...(setup.length
      ? [
          "Setup commands, run first, in this order, to build workspace packages and prepare tools:",
          ...setup.map((c) => `- \`${c}\``),
        ]
      : []),
    fixtures.length
      ? `Test data may be created only at: ${fixtures.join(", ")}.`
      : "No origin is configured for test data: don't create any; say so as a setup blocker if the ticket needs it.",
  ];
};

/** The acceptance criteria section of an issue body, when it has one. */
export const acceptanceCriteria = (body: string): string | undefined => {
  const lines = body.split("\n");
  const start = lines.findIndex((l) =>
    /^\s*(#{1,6}\s*|\*\*)?\s*acceptance criteria\b/i.test(l),
  );
  if (start < 0) return undefined;
  const level = /^\s*(#{1,6})\s/.exec(lines[start])?.[1].length;
  const inline = lines[start]
    .replace(
      /^\s*(?:#{1,6}\s*|\*\*)?\s*acceptance criteria\b(?:\*\*)?\s*:?\s*(?:\*\*)?\s*/i,
      "",
    )
    .trim();
  const section: Array<string> = inline ? [inline] : [];
  for (const line of lines.slice(start + 1)) {
    const heading = /^\s*(#{1,6})\s/.exec(line);
    if (heading && (!level || heading[1].length <= level)) break;
    if (!level && /^\s*\*\*[^*]+\*\*\s*$/.test(line)) break;
    section.push(line);
  }
  return section.join("\n").trim() || undefined;
};

/**
 * QA of an issue's merged work, or of a PR, as a task: the issue and what
 * it asks for, the merged PRs and what they changed, what people said, the
 * organization's testing notes, and the names of the logins it may use.
 * The checkout is the repository's default branch, the merged code, so the
 * agent can read how it runs. Report only: Kado never moves the card or
 * closes the issue.
 */
export const qaTask = async (args: {
  readonly get: RepoGet;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /** Who asked, or what started it, such as the card entering Testing. */
  readonly requestedBy: string;
  readonly deliveryId: string;
  readonly thread?: { team: string; channel: string; threadTs: string };
  /** Testing notes, as lines an agent reads. */
  readonly notes?: ReadonlyArray<string>;
  /** The organization's logins, by name: never values. */
  readonly secrets?: ReadonlyArray<
    Pick<SecretMetadata, "name" | "description" | "fields">
  >;
  /** Kado's own PRs for the issue, in this repository. */
  readonly pulls?: ReadonlyArray<number>;
  readonly attachments?: ReadonlyArray<StoredAttachment>;
  /** The steps and notes the person who asked gave, run as the plan. */
  readonly plan?: QaPlan;
  /** The repository's QA settings: its targets, setup commands and fixture origins. */
  readonly settings?: RepositorySettings["qa"];
  /** The merge commit a deployed test must run, once its deployment is confirmed. */
  readonly deployed?: {
    readonly commit: string;
    readonly environment?: string;
  };
}): Promise<CreateTaskInput> => {
  const repository = `${args.owner}/${args.repo}`;
  const [info, item] = await Promise.all([
    args.get<{ default_branch: string }>(""),
    args.get<IssueItem>(`/issues/${args.number}`),
  ]);
  const isPull = Boolean(item.pull_request);

  // The merged work: the PR itself, or the issue's linked PRs that merged.
  const numbers = new Set<number>(isPull ? [args.number] : args.pulls);
  const elsewhere: Array<string> = [];
  if (!isPull) {
    const timeline = await args
      .get<Array<TimelineEvent>>(`/issues/${args.number}/timeline?per_page=100`)
      .catch(() => [] as Array<TimelineEvent>);
    for (const event of timeline) {
      const linked = event.source?.issue;
      if (event.event !== "cross-referenced" || !linked?.pull_request) continue;
      if (!linked.pull_request.merged_at) continue;
      const from = linked.repository?.full_name;
      if (!from || from.toLowerCase() === repository.toLowerCase()) {
        numbers.add(linked.number);
      } else {
        elsewhere.push(linked.html_url ?? `${from}#${linked.number}`);
      }
    }
  }
  const pulls: Array<string> = [];
  for (const number of [...numbers].slice(0, MAX_PULLS)) {
    try {
      const pr = await args.get<PullItem>(`/pulls/${number}`);
      const files = await args
        .get<
          Array<{ filename: string; additions?: number; deletions?: number }>
        >(`/pulls/${number}/files?per_page=100`)
        .catch(() => []);
      pulls.push(
        [
          `- [#${pr.number} ${pr.title}](${pr.html_url})${pr.merged_at ? `, merged ${pr.merged_at.slice(0, 10)}` : ", not merged"}${pr.merge_commit_sha ? ` as ${pr.merge_commit_sha.slice(0, 7)}` : ""}`,
          ...files
            .slice(0, MAX_FILES)
            .map(
              (f) =>
                `  - ${f.filename} (+${f.additions ?? 0} -${f.deletions ?? 0})`,
            ),
          ...(files.length > MAX_FILES
            ? [`  - and ${files.length - MAX_FILES} more files`]
            : []),
        ].join("\n"),
      );
    } catch {
      pulls.push(`- #${number} (couldn't be read)`);
    }
  }
  pulls.push(...elsewhere.map((link) => `- ${link} (another repository)`));

  const comments = await args
    .get<Array<{ user?: { login: string; type?: string }; body?: string }>>(
      `/issues/${args.number}/comments?per_page=100`,
    )
    .catch(() => []);
  const said = comments
    .filter(
      (c) =>
        c.body?.trim() &&
        c.user?.type !== "Bot" &&
        !c.body.includes("<!-- kado:"),
    )
    .slice(-MAX_COMMENTS)
    .map(
      (c) =>
        `@${c.user?.login ?? "someone"}: ${(c.body ?? "").trim().slice(0, 1_500)}`,
    );

  const body = item.body?.trim() ?? "";
  const criteria = acceptanceCriteria(body);
  const secrets = args.secrets ?? [];
  const thread = args.thread;
  return {
    kind: "qa",
    requiredCapabilities: ["qa"],
    source: {
      kind: "github",
      deliveryId: args.deliveryId,
      link: item.html_url,
      context: {
        installationId: args.installationId,
        owner: args.owner,
        repo: args.repo,
        defaultBranch: info.default_branch,
        // Where the report goes. No issueNodeId: QA mustn't take over the
        // issue's pointer to its work.
        issueNumber: args.number,
        ...(item.node_id ? { qaNodeId: item.node_id } : {}),
        qa: 1,
        requestedBy: args.requestedBy,
        ...(thread
          ? {
              team: thread.team,
              channel: thread.channel,
              threadTs: thread.threadTs,
            }
          : {}),
      },
    },
    title: `QA ${repository}#${args.number}: ${item.title}`.slice(0, 200),
    instructions: [
      `QA ${isPull ? "pull request" : "issue"} ${repository}#${args.number}: ${item.title}`,
      item.html_url,
      "",
      body || "(no description)",
      "",
      "## Acceptance criteria",
      "",
      criteria ??
        "The issue has no acceptance criteria section: test what it asks for, as its description says.",
      "",
      "## The merged work",
      "",
      ...(pulls.length
        ? pulls
        : [
            "No merged PR is linked to it. Test what the default branch does now, and say so.",
          ]),
      "",
      ...(said.length ? ["## What people said", "", ...said, ""] : []),
      "## Testing notes",
      "",
      ...(args.notes?.length
        ? args.notes
        : [
            "(None yet. Whatever you find out about where and how to test here goes in `learned`.)",
          ]),
      "",
      "## QA targets",
      "",
      ...qaTargetLines(args.settings),
      "",
      ...(args.deployed
        ? [
            "## Deployment",
            "",
            `Kado confirmed that ${args.deployed.environment ? `the ${args.deployed.environment} deployment` : "the deployment"} runs ${args.deployed.commit.slice(0, 7)}, the merged commit. Record it as the tested commit.`,
            "",
          ]
        : []),
      "## Logins",
      "",
      ...(secrets.length
        ? secrets.map(
            (s) =>
              `- ${s.name}${s.description ? `: ${s.description}` : ""} (fields: ${s.fields.join(", ")})`,
          )
        : [
            "None are set for this organization. If you need one, say which in `needs`; a person adds it privately.",
          ]),
      "",
      `The checkout is ${repository} at ${info.default_branch}, the merged code. @${args.requestedBy.replace(/^@/, "")} asked for this QA.`,
    ].join("\n"),
    repository,
    baseRef: info.default_branch,
    ...(args.attachments?.length ? { attachments: [...args.attachments] } : {}),
    ...(args.plan && (args.plan.steps.length || args.plan.notes)
      ? { qaPlan: args.plan }
      : {}),
  };
};

/**
 * What a step ended as. `fail` is a product failure and `blocked` an
 * environment or setup blocker; `not-verified` wasn't exercised.
 */
export const QaResult = z.enum(["pass", "fail", "blocked", "not-verified"]);
export type QaResult = z.infer<typeof QaResult>;

/** The names agents write for each result, besides its own. */
const RESULT_NAMES: Record<string, QaResult> = {
  pass: "pass",
  passed: "pass",
  ok: "pass",
  fail: "fail",
  failed: "fail",
  failure: "fail",
  error: "fail",
  "product-failure": "fail",
  "product failure": "fail",
  blocked: "blocked",
  blocker: "blocked",
  "not-verified": "not-verified",
  "not verified": "not-verified",
  unverified: "not-verified",
  skipped: "not-verified",
  inconclusive: "not-verified",
  unknown: "not-verified",
};

const resultOf = (value: unknown): QaResult | undefined =>
  RESULT_NAMES[String(value).trim().toLowerCase()];

export const QaStep = z.strictObject({
  step: z.string(),
  result: QaResult,
  screenshot: z.string().optional(),
  note: z.string().optional(),
  /** What the evidence is: live, ci, spec or mock. */
  evidence: z.string().optional(),
  /** The root prerequisite behind a blocked or unverified step; steps sharing one are listed once. */
  blocker: z.string().optional(),
});
export type QaStep = z.infer<typeof QaStep>;

export const QaLearned = z.strictObject({
  subject: z.string(),
  text: z.string(),
  repository: z.string().optional(),
});
export type QaLearned = z.infer<typeof QaLearned>;

export const QaTruncatedCounts = z.strictObject({
  pass: z.number(),
  fail: z.number(),
  blocked: z.number(),
  "not-verified": z.number(),
});
export type QaTruncatedCounts = z.infer<typeof QaTruncatedCounts>;

export const QaReport = z.strictObject({
  summary: z.string(),
  steps: z.array(QaStep).readonly(),
  /** Counts of parsed steps omitted past the 30-step display cap, included in verdict math. */
  truncated: QaTruncatedCounts.optional(),
  needs: z.array(z.string()).readonly(),
  /** Explicit login requirement flag from structured QA output, when provided. */
  needsLogin: z.boolean().optional(),
  learned: z.array(QaLearned).readonly(),
  /** The commit and environment tested, and CI or deployment links. */
  commit: z.string().optional(),
  environment: z.string().optional(),
  links: z.array(z.string()).readonly().optional(),
});
export type QaReport = z.infer<typeof QaReport>;

/** A QA agent's JSON block: each field is checked where it's used. */
const ReportBlock = z.record(z.string(), JsonValue);

const text = (value: JsonValue | undefined, max: number): string | undefined =>
  typeof value === "string" && value.trim()
    ? value.trim().slice(0, max)
    : undefined;

/**
 * The report a QA agent wrote: the last JSON block in its message with a
 * `summary`. Without one, the whole message is the summary.
 * Unrecognized step results are kept as `not-verified` (never silently
 * dropped), and steps past the 30-step display limit still count toward the
 * verdict so failures can never disappear behind truncation.
 */
export const qaReportOf = (message: string): QaReport => {
  for (const block of jsonBlocksOf(message)) {
    try {
      const parsed = ReportBlock.parse(JSON.parse(block));
      const summary = text(parsed.summary, 20_000);
      if (!summary) continue;
      const list = (value: JsonValue | undefined) =>
        Array.isArray(value) ? value : [];
      const allSteps: Array<QaStep> = [];
      for (const rawStep of list(parsed.steps)) {
        const s = (rawStep ?? {}) as Record<string, JsonValue>;
        const step = text(s.step, 500);
        if (!step) continue;
        const rawResult =
          typeof s.result === "string"
            ? s.result.trim()
            : typeof s.result === "number" || typeof s.result === "boolean"
              ? String(s.result)
              : s.result && typeof s.result === "object"
                ? JSON.stringify(s.result)
                : "";
        if (!rawResult) continue;
        const mapped = resultOf(rawResult);
        const result: QaResult = mapped ?? "not-verified";
        const screenshot = text(s.screenshot, 100);
        const existingNote = text(s.note, 1_000);
        const note = mapped
          ? existingNote
          : [
              existingNote,
              `Unrecognized step result: "${rawResult.slice(0, 60)}"`,
            ]
              .filter(Boolean)
              .join(" ")
              .slice(0, 1_000);
        const evidence = text(s.evidence, 20);
        const blocker = text(s.blocker, 300);
        allSteps.push({
          step,
          result,
          ...(screenshot ? { screenshot } : {}),
          ...(note ? { note } : {}),
          ...(evidence ? { evidence } : {}),
          ...(blocker ? { blocker } : {}),
        });
      }
      const steps = allSteps.slice(0, 30);
      const overflow = allSteps.slice(30);
      const truncated: QaTruncatedCounts | undefined = overflow.length
        ? {
            pass: overflow.filter((s) => s.result === "pass").length,
            fail: overflow.filter((s) => s.result === "fail").length,
            blocked: overflow.filter((s) => s.result === "blocked").length,
            "not-verified": overflow.filter((s) => s.result === "not-verified")
              .length,
          }
        : undefined;
      return {
        summary,
        steps,
        ...(truncated ? { truncated } : {}),
        ...(typeof parsed.needsLogin === "boolean"
          ? { needsLogin: parsed.needsLogin }
          : {}),
        ...(text(parsed.commit, 60)
          ? { commit: text(parsed.commit, 60)! }
          : {}),
        ...(text(parsed.environment, 200)
          ? { environment: text(parsed.environment, 200)! }
          : {}),
        links: list(parsed.links)
          .map((l) => text(l, 500))
          .filter((l): l is string => Boolean(l && /^https?:\/\//.test(l)))
          .slice(0, 10),
        needs: list(parsed.needs)
          .map((n) => text(n, 500))
          .filter((n): n is string => Boolean(n))
          .slice(0, 10),
        learned: list(parsed.learned)
          .map((l) => (l ?? {}) as Record<string, JsonValue>)
          .filter((l) => text(l.subject, 200) && text(l.text, 500))
          .slice(0, 5)
          .map((l) => {
            const repository = text(l.repository, 100);
            return {
              subject: text(l.subject, 200)!,
              text: text(l.text, 500)!,
              ...(repository && /^[\w.-]+$/.test(repository)
                ? { repository }
                : {}),
            };
          }),
      };
    } catch {
      // Not the report; keep looking.
    }
  }
  return { summary: message.trim(), steps: [], needs: [], learned: [] };
};

/** A report with every secret value taken out, before anything is posted. */
export const redactReport = (
  report: QaReport,
  values: ReadonlyArray<string>,
): QaReport => {
  if (!values.length) return report;
  const r = (s: string) => redact(s, values);
  return {
    summary: r(report.summary),
    steps: report.steps.map((s) => ({
      ...s,
      step: r(s.step),
      ...(s.note ? { note: r(s.note) } : {}),
      ...(s.blocker ? { blocker: r(s.blocker) } : {}),
    })),
    needs: report.needs.map(r),
    ...(report.environment ? { environment: r(report.environment) } : {}),
    ...(report.commit ? { commit: r(report.commit) } : {}),
    ...(report.links ? { links: report.links.map(r) } : {}),
    learned: report.learned.map((l) => ({
      ...l,
      subject: r(l.subject),
      text: r(l.text),
    })),
  };
};

const LABEL: Record<QaResult, string> = {
  pass: "Pass",
  fail: "Product failure",
  blocked: "Blocker",
  "not-verified": "Not verified",
};

const RESULTS = ["pass", "fail", "blocked", "not-verified"] as const;

/**
 * Steps as the report lists them: a blocker several steps share is one
 * entry naming every step it stops, not one apparent defect per step.
 */
const stepLines = (
  steps: ReadonlyArray<QaStep>,
  image: (name: string | undefined, alt: string) => string | undefined,
): Array<string> => {
  const grouped = new Map<string, Array<QaStep>>();
  const lines: Array<string> = [];
  for (const s of steps) {
    if (s.blocker && s.result !== "pass" && s.result !== "fail") {
      const key = s.blocker.toLowerCase();
      if (grouped.has(key)) {
        grouped.get(key)!.push(s);
        continue;
      }
      grouped.set(key, [s]);
      lines.push(`\u0000${key}`);
      continue;
    }
    const shot = image(s.screenshot, s.step);
    lines.push(
      `- **${LABEL[s.result]}**${s.evidence ? ` (${s.evidence})` : ""}: ${s.step}${s.note ? `. ${s.note}` : ""}`,
      ...(shot ? ["", `  ${shot}`, ""] : []),
    );
  }
  return lines.flatMap((l) => {
    if (!l.startsWith("\u0000")) return [l];
    const list = grouped.get(l.slice(1))!;
    return [
      `- **${LABEL[list[0].result]}**: ${list[0].blocker}`,
      ...list.map(
        (s) => `  - affects: ${s.step}${s.note ? `. ${s.note}` : ""}`,
      ),
    ];
  });
};

/** Total steps across displayed and overflow steps. */
const countFor = (report: QaReport, r: QaResult): number =>
  report.steps.filter((s) => s.result === r).length +
  (report.truncated?.[r] ?? 0);

const totalSteps = (report: QaReport): number =>
  report.steps.length +
  (report.truncated
    ? report.truncated.pass +
      report.truncated.fail +
      report.truncated.blocked +
      report.truncated["not-verified"]
    : 0);

/** The verdict a report opens with, computed across all parsed steps. */
export const qaVerdict = (report: QaReport): string | undefined => {
  const total = totalSteps(report);
  if (!total) return undefined;
  const n = (r: QaResult) => countFor(report, r);
  if (n("fail")) {
    return `Product failure in ${n("fail")} of ${total} steps`;
  }
  if (n("blocked")) {
    return "Blocked, no product failure observed: see what's needed below";
  }
  if (n("not-verified")) {
    return `${n("pass")} passed, ${n("not-verified")} not verified`;
  }
  return "Pass";
};

const LOGIN_NEED =
  /\b(log ?in|sign[- ]?in|credential|password|account|user ?name)s?\b/i;
const NEGATED_LOGIN_NEED =
  /\b(?:no|not|without|doesn't|does\s+not|don't|do\s+not)\b.{0,24}\b(?:log ?in|sign[- ]?in|credential|password|account|user ?name)s?\b/i;

/** Whether a report asks for a login, so Slack offers to add one. */
export const needsLogin = (report: QaReport): boolean => {
  if (typeof report.needsLogin === "boolean") return report.needsLogin;
  return report.needs.some(
    (n) => LOGIN_NEED.test(n) && !NEGATED_LOGIN_NEED.test(n),
  );
};

/**
 * Whether a GitHub QA comment carries Kado's structured Pass verdict header.
 * Checks only the anchored header block right after `<!-- kado:qa -->` so
 * quoted text inside a summary or step note cannot spoof a passing verdict.
 */
export const qaCommentPassed = (body: string): boolean => {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "<!-- kado:qa -->") return false;
  return (
    lines[1]?.startsWith("**QA report**") && lines[3] === "**Verdict: Pass.**"
  );
};

/** Strip Kado HTML comment markers from untrusted report text before posting. */
const stripQaMarker = (value: string): string =>
  value.replace(/<!--\s*kado:[^>]*-->/gi, "");

/**
 * The QA report as one GitHub comment: the summary, each step with its
 * result and screenshot inline, what Kado needs, and that people decide.
 */
export const qaCommentBody = (args: {
  readonly report: QaReport;
  readonly screenshots: ReadonlyArray<PostedScreenshot>;
  readonly requestedBy?: string;
}): string => {
  const { report } = args;
  const shown = new Set<string>();
  const image = (name: string | undefined, alt: string) => {
    const shot = name
      ? args.screenshots.find((s) => s.name === name)
      : undefined;
    if (!shot?.url) return undefined;
    shown.add(shot.name);
    return `![${alt.replace(/[[\]]/g, "")}](${shot.url})`;
  };
  const counts = RESULTS.map((r) => [r, countFor(report, r)] as const)
    .filter(([, n]) => n > 0)
    .map(([r, n]) => `${n} ${LABEL[r].toLowerCase()}`)
    .join(", ");
  const steps = stepLines(report.steps, image);
  const verdict = qaVerdict(report);
  const tested = [
    report.commit ? `commit ${report.commit.slice(0, 7)}` : undefined,
    report.environment ? `environment ${report.environment}` : undefined,
  ].filter(Boolean);
  const rest = args.screenshots.filter((s) => s.url && !shown.has(s.name));
  return [
    "<!-- kado:qa -->",
    `**QA report**${counts ? ` (${counts})` : ""}${args.requestedBy ? `, for @${args.requestedBy.replace(/^@/, "")}` : ""}`,
    "",
    ...(verdict ? [`**Verdict: ${verdict}.**`] : []),
    ...(tested.length ? ["", `Tested ${tested.join(", ")}.`] : []),
    ...(report.links?.length ? ["", ...report.links.map((l) => `- ${l}`)] : []),
    "",
    stripQaMarker(report.summary),
    ...(steps.length ? ["", "**Steps**", "", ...steps.map(stripQaMarker)] : []),
    ...(rest.length
      ? [
          "",
          "**More screenshots**",
          "",
          ...rest.map((s) => `![${s.caption ?? s.name}](${s.url})`),
        ]
      : []),
    ...(report.needs.length
      ? ["", "**What I need**", "", ...report.needs.map((n) => `- ${n}`)]
      : []),
    "",
    "_People verify this and move the card when it passes; I don't._",
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
};

/** The same report for Slack, where the screenshots go as files. */
export const qaSlackText = (args: {
  readonly report: QaReport;
  readonly link: string;
  readonly ref: string;
}): string => {
  const { report } = args;
  return [
    `QA of <${args.link}|${args.ref}>:`,
    "",
    report.summary,
    ...(report.steps.length
      ? [
          "",
          ...report.steps.map(
            (s) =>
              `• *${LABEL[s.result]}*: ${s.step}${s.note ? `. ${s.note}` : ""}${s.blocker ? ` (blocker: ${s.blocker})` : ""}`,
          ),
        ]
      : []),
    ...(report.needs.length
      ? ["", "*What I need*", ...report.needs.map((n) => `• ${n}`)]
      : []),
  ]
    .join("\n")
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "<$2|$1>");
};

/**
 * Starts QA: asked for on an issue or PR, from the assistant, or when a
 * card enters its board's Testing column: one Kado worked on, or, when the
 * org allows it, one people built with a merged PR.
 */
export class QaStarter {
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly memory?: OrgMemoryProvider,
    private readonly secrets?: SecretStore,
    private readonly log: (line: Record<string, JsonValue>) => void = (line) =>
      console.log(JSON.stringify(line)),
    /** How long a card waits for its deployment before QA reports a blocker; kept under the dispatcher's 60s timeout. */
    private readonly deployWait: Pick<
      WaitOptions,
      "timeoutMs" | "intervalMs" | "sleep" | "now"
    > = { timeoutMs: 40_000, intervalMs: 10_000 },
  ) {}

  /**
   * What the repository's latest deployment of `commit` is, or of a later
   * commit that contains it. Undefined when GitHub knows of none.
   */
  private async deploymentOf(
    installationId: number,
    repository: string,
    commit: string,
    environment: string,
  ): Promise<DeploymentView | undefined> {
    const env = `&environment=${encodeURIComponent(environment)}`;
    const get = <T>(path: string) =>
      this.app.request<T>(
        installationId,
        "GET",
        `/repos/${repository}${path}`,
        undefined,
        repository.split("/")[1],
      );
    type Deployment = { id: number; sha: string; environment?: string };
    const view = async (d: Deployment): Promise<DeploymentView> => {
      const [status] = await get<
        Array<{ state: string; environment_url?: string }>
      >(`/deployments/${d.id}/statuses?per_page=1`);
      return {
        state: (status?.state as DeploymentView["state"]) ?? "pending",
        sha: d.sha,
        ...(status?.environment_url ? { url: status.environment_url } : {}),
      };
    };
    const own = await get<Array<Deployment>>(
      `/deployments?sha=${commit}${env}&per_page=1`,
    );
    if (own[0]) return view(own[0]);
    // A later deployment holds the commit when it is ahead of it.
    const [latest] = await get<Array<Deployment>>(
      `/deployments?per_page=1${env}`,
    );
    if (!latest) return undefined;
    const seen = await view(latest);
    if (seen.state !== "success") return seen;
    const { status } = await get<{ status: string }>(
      `/compare/${commit}...${latest.sha}`,
    );
    return status === "ahead" || status === "identical"
      ? { ...seen, sha: commit }
      : seen;
  }

  /**
   * Whether a card's merged work is deployed where QA will test it: the
   * merge commit's deployment, waited for within a bound. Only for
   * repositories that set `qa.deployment`, and only that environment. A failed, old, unknown or slow
   * deployment is posted on the issue as a blocker, and no run starts.
   */
  private async deployment(
    installationId: number,
    repository: string,
    issueNumber: number,
    pulls: ReadonlyArray<number>,
    settings: RepositorySettings["qa"] | undefined,
  ): Promise<
    | { ok: true; deployed?: { commit: string; environment?: string } }
    | { ok: false }
  > {
    const environment = settings?.deployment?.environment;
    if (!environment || !pulls.length) return { ok: true };
    const get = <T>(path: string) =>
      this.app.request<T>(
        installationId,
        "GET",
        `/repos/${repository}${path}`,
        undefined,
        repository.split("/")[1],
      );
    const merged = (
      await Promise.all(
        pulls.map((n) => get<PullItem>(`/pulls/${n}`).catch(() => undefined)),
      )
    )
      .filter((p) => p?.merged_at && p.merge_commit_sha)
      .sort((a, b) => b!.merged_at!.localeCompare(a!.merged_at!));
    const commit = merged[0]?.merge_commit_sha;
    if (!commit) return { ok: true };
    const gate = await waitForDeployment(
      commit,
      () => this.deploymentOf(installationId, repository, commit, environment),
      this.deployWait,
    );
    if (gate.action === "proceed") {
      return { ok: true, deployed: { commit: gate.revision, environment } };
    }
    const reason = `${gate.reason}. This is a deployment blocker, not a product failure: QA wasn't started for ${commit.slice(0, 7)}. Move the card out of Testing and back once the change is deployed.`;
    await this.app.request(
      installationId,
      "POST",
      `/repos/${repository}/issues/${issueNumber}/comments`,
      { body: `<!-- kado:qa-blocked -->\n**QA not started:** ${reason}` },
      repository.split("/")[1],
    );
    this.log({
      msg: "kado.qa_deployment_blocked",
      repository,
      issueNumber,
      reason,
    });
    return { ok: false };
  }

  /** The organization's and repository's testing notes, as lines. */
  private async notes(owner: string, repo: string): Promise<Array<string>> {
    const notes = (await this.memory?.list(owner).catch(() => [])) ?? [];
    return notes
      .filter(
        (n) =>
          n.kind === "testing" &&
          n.status === "active" &&
          (!n.repository || n.repository.toLowerCase() === repo.toLowerCase()),
      )
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, 20)
      .map((n) => `- ${describeNote(n)}`);
  }

  /** A QA task for an issue or PR. */
  public async task(args: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly requestedBy: string;
    readonly deliveryId: string;
    readonly installationId?: number;
    readonly thread?: { team: string; channel: string; threadTs: string };
    readonly pulls?: ReadonlyArray<number>;
    readonly attachments?: ReadonlyArray<StoredAttachment>;
    readonly plan?: QaPlan;
    readonly deployed?: { commit: string; environment?: string };
  }): Promise<CreateTaskInput> {
    const installationId =
      args.installationId ?? (await this.app.installationFor(args.owner));
    const repository = `${args.owner}/${args.repo}`;
    return qaTask({
      get: <T>(path: string) =>
        this.app.request<T>(
          installationId,
          "GET",
          `/repos/${repository}${path}`,
          undefined,
          args.repo,
        ),
      installationId,
      owner: args.owner,
      repo: args.repo,
      number: args.number,
      requestedBy: args.requestedBy,
      deliveryId: args.deliveryId,
      ...(args.thread ? { thread: args.thread } : {}),
      notes: await this.notes(args.owner, args.repo),
      secrets: (await this.secrets?.list(args.owner)) ?? [],
      ...(args.pulls ? { pulls: args.pulls } : {}),
      ...(args.attachments ? { attachments: args.attachments } : {}),
      ...(args.plan ? { plan: args.plan } : {}),
      ...(args.deployed ? { deployed: args.deployed } : {}),
      settings: (await this.coordinator.getRepository(repository))?.settings.qa,
    });
  }

  /**
   * Cards that just entered a Testing column: a QA run for each issue Kado
   * worked on, once per entry. Never throws; one that can't start is
   * logged, and the card stays where people put it.
   */
  public async enteredTesting(
    entries: ReadonlyArray<TestingEntry>,
    by?: string,
  ): Promise<number> {
    let started = 0;
    for (const entry of entries) {
      try {
        if (await this.fromCard(entry, by)) started++;
      } catch (error) {
        this.log({
          msg: "kado.qa_not_started",
          contentId: entry.contentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return started;
  }

  /**
   * A card Kado didn't build, when the org lets Kado QA those: found from
   * its issue and the merged PRs linked to it. Nothing starts, and nothing
   * is posted, without a merged PR that changes more than docs, CI or tests.
   */
  private async fromPeoplesCard(
    entry: TestingEntry,
    by?: string,
  ): Promise<boolean> {
    const boardOwner = entry.board.slice(0, entry.board.lastIndexOf("/"));
    if (!(await this.coordinator.getOrgSettings(boardOwner)).qaPeopleCards) {
      return false;
    }
    const skip = (reason: string): false => {
      this.log({
        msg: "kado.qa_skipped",
        contentId: entry.contentId,
        reason,
      });
      return false;
    };
    const boardInstallation = await this.app.installationFor(boardOwner);
    const data = await this.app.graphql<{ node: CardIssue | null }>(
      boardInstallation,
      CARD_ISSUE,
      { id: entry.contentId },
    );
    const issue = data.node;
    // Only issues: a PR on a board is reviewed, not QA'd from here.
    if (!issue?.number || !issue.repository) return false;
    const repository = issue.repository.nameWithOwner;
    const [owner, repo] = repository.split("/");
    const sameRepo = (p: CardPull | null | undefined): p is CardPull =>
      Boolean(
        p?.merged &&
        p.number &&
        p.repository?.nameWithOwner.toLowerCase() === repository.toLowerCase(),
      );
    const pulls = [
      ...new Set(
        [
          ...(issue.closedByPullRequestsReferences?.nodes ?? []),
          ...(issue.timelineItems?.nodes ?? []).map((n) => n?.source),
        ]
          .filter(sameRepo)
          .map((p) => p.number),
      ),
    ].slice(0, MAX_PULLS);
    if (!pulls.length) return skip("no merged PR in the issue's repository");
    const installationId =
      owner.toLowerCase() === boardOwner.toLowerCase()
        ? boardInstallation
        : await this.app.installationFor(owner);
    let testable = false;
    const get: RepoGet = (path) =>
      this.app.request(
        installationId,
        "GET",
        `/repos/${repository}${path}`,
        undefined,
        repo,
      );
    for (const number of pulls) {
      const files = await pullFiles(get, number);
      if (files.some((f) => !untestable(f.filename))) {
        testable = true;
        break;
      }
    }
    if (!testable) return skip("merged PRs only change docs, CI or tests");
    return this.start(entry, {
      owner,
      repo,
      number: issue.number,
      installationId,
      pulls,
      requestedBy:
        issue.assignees?.nodes?.find((a) => a?.login)?.login ??
        by ??
        this.app.accountLogin,
    });
  }

  private async fromCard(entry: TestingEntry, by?: string): Promise<boolean> {
    const task = await this.coordinator.taskForConversation(
      `github:${entry.contentId}`,
    );
    const c = task?.source.context;
    if (!task || !c?.owner || !c.repo || !c.issueNumber) {
      return this.fromPeoplesCard(entry, by);
    }
    if (task.workflow && !task.workflow.policy.qaOnTesting) {
      this.log({
        msg: "kado.qa_skipped",
        contentId: entry.contentId,
        reason: `workflow ${task.workflow.name}@${task.workflow.version} has no QA step`,
      });
      return false;
    }
    const pulls = (await this.coordinator.listPullRequests())
      .filter(
        (p) =>
          p.taskId === task.taskId &&
          p.repository.toLowerCase() === `${c.owner}/${c.repo}`.toLowerCase(),
      )
      .map((p) => p.number);
    return this.start(entry, {
      owner: String(c.owner),
      repo: String(c.repo),
      number: Number(c.issueNumber),
      ...(c.installationId ? { installationId: Number(c.installationId) } : {}),
      pulls,
      requestedBy:
        by ?? (c.requestedBy ? String(c.requestedBy) : this.app.accountLogin),
    });
  }

  /** The run for a card entering Testing, claimed once per entry. */
  private async start(
    entry: TestingEntry,
    card: {
      readonly owner: string;
      readonly repo: string;
      readonly number: number;
      readonly installationId?: number;
      readonly pulls: ReadonlyArray<number>;
      readonly requestedBy: string;
    },
  ): Promise<boolean> {
    if (!(await this.coordinator.claimEvent("qa-testing", entry.entry))) {
      return false;
    }
    try {
      const { pulls } = card;
      const installationId =
        card.installationId ?? (await this.app.installationFor(card.owner));
      const repository = `${card.owner}/${card.repo}`;
      const gate = await this.deployment(
        installationId,
        repository,
        card.number,
        pulls,
        (await this.coordinator.getRepository(repository))?.settings.qa,
      );
      if (!gate.ok) return false;
      const input = await this.task({
        ...(gate.deployed ? { deployed: gate.deployed } : {}),
        owner: card.owner,
        repo: card.repo,
        number: card.number,
        requestedBy: card.requestedBy,
        deliveryId: `qa-testing:${entry.entry}`,
        installationId,
        ...(pulls.length ? { pulls } : {}),
      });
      await this.coordinator.createTask(input);
      this.log({
        msg: "kado.qa_started",
        contentId: entry.contentId,
        board: entry.board,
      });
      return true;
    } catch (error) {
      // Let a retry of the same entry try again.
      await this.coordinator
        .releaseEvent("qa-testing", entry.entry)
        .catch(() => undefined);
      throw error;
    }
  }
}
