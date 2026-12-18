import { z } from "zod";

/** One card as a check-in reported it. */
export const ReportedItem = z.object({
  /** "owner/repo#number". */
  item: z.string(),
  state: z.string(),
  /**
   * What the board showed for it (column, run, PR state), worked out in
   * code. Moved is judged by this when both reports have it; `state` is the
   * model's wording, for display.
   */
  facts: z.string().optional(),
  /** Who it's waiting on, as GitHub logins; empty when nobody. */
  waitingOn: z.array(z.string()),
});
export type ReportedItem = z.infer<typeof ReportedItem>;

/** What the last check-in on a board reported. */
export const CheckinReport = z.object({
  board: z.string(),
  /** The organization's calendar day it was made on, "2026-10-28". */
  day: z.string(),
  items: z.array(ReportedItem),
  at: z.string(),
  /** The check-in run that made it. */
  assignmentId: z.string().optional(),
});
export type CheckinReport = z.infer<typeof CheckinReport>;

export interface CheckinChanges {
  /** The first check-in of the day gives the full picture. */
  readonly first: boolean;
  readonly new: Array<ReportedItem>;
  readonly moved: Array<{ before: ReportedItem; after: ReportedItem }>;
  /** Items that were on the last report and are gone: merged, closed or removed. */
  readonly resolved: Array<ReportedItem>;
  readonly unchanged: Array<ReportedItem>;
  /** Nothing to say: not the first of the day, and nothing moved. */
  readonly silent: boolean;
}

const same = (a: ReportedItem, b: ReportedItem) =>
  (a.facts !== undefined && b.facts !== undefined
    ? a.facts === b.facts
    : a.state === b.state) &&
  [...a.waitingOn].sort().join(",").toLowerCase() ===
    [...b.waitingOn].sort().join(",").toLowerCase();

/** What changed since the last report: new, moved, resolved and unchanged. */
export const compareCheckin = (
  previous: CheckinReport | undefined,
  items: Array<ReportedItem>,
  day: string,
): CheckinChanges => {
  const first = !previous || previous.day !== day;
  const before = new Map(
    (previous?.items ?? []).map((i) => [i.item.toLowerCase(), i]),
  );
  const now = new Set(items.map((i) => i.item.toLowerCase()));
  const out = {
    new: [] as Array<ReportedItem>,
    moved: [] as Array<{ before: ReportedItem; after: ReportedItem }>,
    unchanged: [] as Array<ReportedItem>,
    resolved: (previous?.items ?? []).filter(
      (i) => !now.has(i.item.toLowerCase()),
    ),
  };
  for (const item of items) {
    const was = before.get(item.item.toLowerCase());
    if (!was) out.new.push(item);
    else if (same(was, item)) out.unchanged.push(item);
    else out.moved.push({ before: was, after: item });
  }
  const silent =
    !first && !out.new.length && !out.moved.length && !out.resolved.length;
  return { first, ...out, silent };
};

/** Items grouped by the person each waits on: one entry, so one mention, per person. */
export const groupByPerson = <T extends { item: string; waitingOn: string[] }>(
  items: Array<T>,
): Array<{ person: string; items: Array<string> }> => {
  const groups = new Map<string, { person: string; items: Array<string> }>();
  for (const i of items) {
    for (const person of i.waitingOn) {
      const g = groups.get(person.toLowerCase()) ?? { person, items: [] };
      g.items.push(i.item);
      groups.set(person.toLowerCase(), g);
    }
  }
  return [...groups.values()];
};

/** A run that hasn't changed state for this long is stalled, not active. */
export const RETRY_STALLED_AFTER_MS = 2 * 60 * 60 * 1000;

/** The window when there's no earlier check-in report to start it. */
export const POSTED_WINDOW_MS = 60 * 60 * 1000;

/** The action urgent_dm records on an item: a standalone decision prompt. */
export const DECISION_PROMPT = "prompt";

/** The detail a prompt is recorded with: the sending check-in run, then the ask. */
export const promptDetail = (assignmentId: string | undefined, ask: string) =>
  `${assignmentId ?? ""}: ${ask}`;

/** Whether a prompt's detail says it was sent by this check-in run. */
export const promptSentBy = (
  detail: string | undefined,
  assignmentId: string,
): boolean => !!detail?.startsWith(`${assignmentId}:`);

/**
 * Whether a card's latest run is a retry still going: started by a retry,
 * not finished and moving. A failed or stalled run isn't active, so it's
 * still escalated; neither is a run an older retry has nothing to do with.
 */
export const retryInProgress = (
  run:
    | "none"
    | {
        readonly updatedAt: string;
        readonly finished: boolean;
        readonly retry?: boolean;
      }
    | undefined,
  now: Date,
): boolean =>
  !!run &&
  run !== "none" &&
  run.retry === true &&
  !run.finished &&
  now.getTime() - Date.parse(run.updatedAt) <= RETRY_STALLED_AFTER_MS;

/**
 * Whether a standalone decision prompt went out in this check-in's window:
 * since the last check-in's report (an hour back when there is none), and
 * not from that check-in's own run, whose prompts it already reported.
 * Prompt details are written by `promptDetail`.
 */
export const postedRecently = (
  actions: ReadonlyArray<{ action: string; at: string; detail?: string }>,
  now: Date,
  previous?: { at: string; assignmentId?: string },
): boolean => {
  const reportedAt = Date.parse(previous?.at ?? "");
  const since = Number.isNaN(reportedAt)
    ? now.getTime() - POSTED_WINDOW_MS
    : reportedAt;
  return actions.some(
    (a) =>
      a.action === DECISION_PROMPT &&
      Date.parse(a.at) >= since &&
      !(
        previous?.assignmentId && promptSentBy(a.detail, previous.assignmentId)
      ),
  );
};

/** Drops the items named in `skip` (lower-cased references). */
export const withoutRepeats = <T extends { item: string }>(
  items: ReadonlyArray<T>,
  skip: ReadonlySet<string>,
): Array<T> => items.filter((i) => !skip.has(i.item.toLowerCase()));

/** A check-in this short or shorter posts whole, with no thread. */
export const SHORT_CHECKIN_LINES = 3;

/** A line on its own, apart from the post, starts the thread's detail. */
export const THREAD_MARKER = "---";

/** A line that starts with a mention: it's for that person. */
const MENTION = /^\s*(?:[•*-]\s+)?(<@[UW][A-Z0-9]+(?:\|[^>]*)?>|@\w[\w-]*)/;

/** A bullet: one item in a list. */
const BULLET = /^\s*[•*-]\s+/;

/** The kinds an item can be told apart by, in the order they're tried. */
const KINDS: ReadonlyArray<{
  readonly test: RegExp;
  readonly one: string;
  readonly many: string;
}> = [
  {
    test: /\b(test|testing|uat|qa)\b/i,
    one: "card to test",
    many: "cards to test",
  },
  { test: /\breview/i, one: "PR to review", many: "PRs to review" },
  { test: /\bmerg/i, one: "PR to merge", many: "PRs to merge" },
  { test: /\bdecision|\bdecide\b|\?/i, one: "decision", many: "decisions" },
];

/** Counts by kind, "4 cards to test and 1 decision"; items of no known kind are "items". */
const describeKinds = (lines: Array<string>): string => {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const kind = KINDS.find((k) => k.test.test(line));
    const key = kind ? kind.one : "item";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = [...counts].map(([one, n]) => {
    const kind = KINDS.find((k) => k.one === one);
    const name = n === 1 ? one : kind ? kind.many : "items";
    return `${n} ${name}`;
  });
  return parts.length > 1
    ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
    : parts[0];
};

/**
 * A summary for a check-in the model didn't summarize: who it's for and
 * what's waiting, by kind and count.
 */
const summarize = (lines: Array<string>): string => {
  const people = [
    ...new Set(
      lines.map((l) => MENTION.exec(l)?.[1]).filter((m): m is string => !!m),
    ),
  ];
  const bullets = lines.filter((l) => BULLET.test(l));
  const what = describeKinds(bullets.length ? bullets : lines);
  return `${people.length ? `${people.join(" ")} ` : ""}${what}. Details in the thread.`;
};

/** A check-in with no summary: short ones post whole, long ones get one built. */
const fitUnmarked = (
  text: string,
  max: number,
): { post: string; thread?: string } => {
  const body = text.split("\n").filter((l) => l.trim());
  if (body.length <= max) return { post: body.join("\n") };
  return { post: summarize(body), thread: text.trim() };
};

/**
 * A check-in as posted. Three lines or fewer post whole. Longer ones post a
 * short summary and the full list in one thread reply, in the order written.
 * The summary is what comes before a `---` line; with no marker Kado builds
 * one. Nothing is ever cut inside a list or paragraph.
 */
export const fitCheckin = (
  text: string,
  max = SHORT_CHECKIN_LINES,
): { post: string; thread?: string } => {
  const lines = text.trim().split("\n");
  const marker = lines.findIndex((l) => l.trim() === THREAD_MARKER);
  if (marker >= 0) {
    const post = lines
      .slice(0, marker)
      .filter((l) => l.trim())
      .join("\n");
    const thread = lines
      .slice(marker + 1)
      .join("\n")
      .trim();
    if (post) return { post, ...(thread ? { thread } : {}) };
    // An empty summary: treat the details as an unmarked check-in.
    return fitUnmarked(thread, max);
  }
  return fitUnmarked(text, max);
};

/** Why something can't wait for the channel line alone. */
export const URGENT_REASONS = [
  "blocks_release",
  "blocks_prod",
  "security_fix_red_ci",
  "run_waiting_on_them",
  "nudged_twice_no_reply",
] as const;
export type UrgentReason = (typeof URGENT_REASONS)[number];

/** Nudges since the person last replied (a reply is an action noted "reply"). */
export const unansweredNudges = (
  actions: ReadonlyArray<{ action: string }>,
): number => {
  // Newest first.
  let count = 0;
  for (const a of actions) {
    if (a.action === "reply") break;
    if (a.action === "nudge") count++;
  }
  return count;
};

export interface UrgentItem {
  readonly item: string;
  readonly reason: UrgentReason;
  /** What's needed from them. */
  readonly ask: string;
  /** Kado's pick. */
  readonly pick: string;
  readonly url: string;
  /** The item's title, shown with its reference in the link. */
  readonly title?: string;
}

/** The pick as it follows "I'd": its first word in lower case, "CI" kept. */
const pickAfterId = (pick: string): string => {
  const text = pick.replace(/^i'd\s+/i, "").replace(/[.\s]+$/, "");
  return /^[A-Z][^A-Z]/.test(text) || /^[A-Z]$/.test(text)
    ? text[0].toLowerCase() + text.slice(1)
    : text;
};

/** The DM: what's needed, Kado's pick and the link, per item, short. */
export const dmText = (items: ReadonlyArray<UrgentItem>): string =>
  items
    .map(
      (i) =>
        `${i.ask.trim()} I'd ${pickAfterId(i.pick)}. <${i.url}|${[
          i.item,
          i.title,
        ]
          .filter(Boolean)
          .join(" ")
          .replace(/[|<>]/g, "")}>`,
    )
    .join("\n");

/** A card blocked on a person for longer than this is listed each morning. */
export const BLOCKED_LISTED_AFTER_MS = 24 * 60 * 60 * 1000;

export interface BlockedCard {
  /** "owner/repo#number". */
  readonly item: string;
  /** When the card was blocked. */
  readonly since: string;
}

/**
 * The Blocked section of a day's first check-in: one line per card that has
 * waited more than 24h, with its short `repo#N` link and a one-word action.
 * Later check-ins of the day, and cards blocked under 24h, give nothing.
 */
export const blockedSummary = (
  cards: ReadonlyArray<BlockedCard>,
  now: Date,
  first: boolean,
): Array<string> =>
  !first
    ? []
    : cards
        .filter(
          (c) => now.getTime() - Date.parse(c.since) > BLOCKED_LISTED_AFTER_MS,
        )
        .sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
        .map((c) => {
          const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(c.item);
          const [, owner, repo, number] = m ?? [];
          return m
            ? `<https://github.com/${owner}/${repo}/issues/${number}|${repo}#${number}> reply`
            : `${c.item} reply`;
        });

/** Kado's own tool names, which never belong in what a check-in says. */
export const INTERNAL_TOOL_NAMES = [
  "merge_readiness",
  "clear_blockers",
  "checkin_changes",
  "urgent_dm",
  "pm_release",
  "pm_replenish",
  "pm_close_done",
  "item_activity",
  "board_overview",
  "slack_mentions",
  "remember_person",
] as const;

/**
 * What's wrong with a check-in's detail list, empty when it's right: it
 * opens with `*Urgent (N)*`, then `*Quick decisions (N)*`, each N matches the
 * bullets under it, each bullet is one `<link> — blocker → question` line,
 * and no internal tool name appears.
 */
export const checkinFormatProblems = (detail: string): Array<string> => {
  const problems: Array<string> = [];
  const lines = detail.split("\n").filter((l) => l.trim());
  const groups = ["Urgent", "Quick decisions"];
  let group = -1;
  const counts = [0, 0];
  for (const line of lines) {
    const header = /^\*(Urgent|Quick decisions) \((\d+)\)\*$/.exec(line.trim());
    if (header) {
      const at = groups.indexOf(header[1]);
      if (at <= group) problems.push(`group out of order: ${header[1]}`);
      group = at;
      counts[at] = -Number(header[2]);
      continue;
    }
    if (group < 0) {
      problems.push(`text before the first group: ${line}`);
      continue;
    }
    if (!/^• <https?:\/\/[^|>\s]+\|[^|>\s/]+#\d+> — .+ → .+/.test(line)) {
      problems.push(`not a one-line bullet: ${line}`);
    }
    counts[group] += 1;
  }
  groups.forEach((name, at) => {
    if (counts[at] !== 0) {
      problems.push(`${name} count doesn't match its bullets`);
    }
  });
  if (!/^\*Urgent \(\d+\)\*$/.test(lines[0]?.trim() ?? "")) {
    problems.push("doesn't start with *Urgent (N)*");
  }
  for (const name of INTERNAL_TOOL_NAMES) {
    if (detail.includes(name)) problems.push(`mentions a tool: ${name}`);
  }
  if (/\bpropose_\w+/.test(detail)) problems.push("mentions a tool: propose_");
  return problems;
};
