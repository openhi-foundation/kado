import type { ReplenishPolicy } from "@kado/protocol";
import { z } from "zod";
import { dollars, monthName } from "../budget";

/** A Fridge card is released when everything it waits on has landed. */
export const readyToRelease = (
  card: {
    readonly column: string;
    /** Cards or PRs it waits on, as owner/repo#number. */
    readonly waitsOn: ReadonlyArray<string>;
  },
  fridge: string,
  landed: ReadonlySet<string>,
): boolean => {
  const lowered = new Set([...landed].map((l) => l.toLowerCase()));
  return (
    card.column.toLowerCase() === fridge.toLowerCase() &&
    card.waitsOn.length > 0 &&
    card.waitsOn.every((w) => lowered.has(w.toLowerCase()))
  );
};

/** Whether the board's process lets Kado close cards itself. */
export type ClosePolicy = "kado" | "people";

export type CloseDecision =
  | { readonly close: true; readonly evidence: ReadonlyArray<string> }
  | { readonly close: false; readonly ask: boolean; readonly why: string };

/**
 * A card is done when its PR merged and a deploy or QA passed, with that
 * evidence linked. When the board says people move cards to Done, Kado asks
 * (`ask`) instead of closing.
 */
export const closeWithEvidence = (
  card: {
    readonly open: boolean;
    readonly mergedPulls: ReadonlyArray<string>;
    /** Links to a passed deploy, checked by Kado itself. */
    readonly evidence: ReadonlyArray<string>;
  },
  policy: ClosePolicy = "kado",
): CloseDecision => {
  if (!card.open) return { close: false, ask: false, why: "already closed" };
  if (!card.mergedPulls.length) {
    return { close: false, ask: false, why: "no merged PR" };
  }
  if (!card.evidence.length) {
    return { close: false, ask: false, why: "no passed deploy or QA yet" };
  }
  if (policy === "people") {
    return {
      close: false,
      ask: true,
      why: "this board has people move cards to Done",
    };
  }
  return { close: true, evidence: card.evidence };
};

/** Share of the cap, projected over the month, at which admins are told. */
export const LIMIT_WARN_AT = 0.7;
/** At this share the check-in carries an urgent item. */
export const LIMIT_URGENT_AT = 0.9;

export type LimitLevel = "ok" | "warn" | "urgent";

export interface LimitReading {
  /** What's limited: "spend", "model tokens", "GitHub API", "runners". */
  readonly name: string;
  readonly used: number;
  readonly limit: number;
  /** Unit for display, "$" for dollars. */
  readonly unit: string;
}

/** Early-month floor so a few days of spend don't project wildly. */
const MIN_ELAPSED = 0.1;

/** Share of the month gone at `now`, 0 to 1 (by day, UTC). */
export const monthElapsed = (now: Date): number => {
  const days = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return Math.min(
    1,
    Math.max(MIN_ELAPSED, (now.getUTCDate() - 1 + 0.5) / days),
  );
};

export interface LimitStatus {
  readonly reading: LimitReading;
  readonly level: LimitLevel;
  /** Used so far as a share of the limit. */
  readonly share: number;
  /** Where the month ends at this pace, in the reading's unit. */
  readonly projected: number;
  /** Projected as a share of the limit: the month's pace. */
  readonly pace: number;
  /** A limit that would hold the projection at about 70% use. */
  readonly suggested: number;
}

/** Round a suggested limit up to a tidy number. */
const tidy = (n: number): number => {
  if (n <= 0) return 0;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return Math.ceil(n / step) * step;
};

/**
 * Where a limit stands: the month's pace is the projection of use to the
 * month's end as a share of the limit. 70% of it warns; 90% is urgent.
 * Use already past a threshold counts however early in the month.
 */
export const limitStatus = (reading: LimitReading, now: Date): LimitStatus => {
  // A limit of 0 holds everything on purpose; with nothing used there's
  // nothing to warn about.
  const share =
    reading.limit > 0 ? reading.used / reading.limit : reading.used > 0 ? 1 : 0;
  const projected = reading.used / monthElapsed(now);
  const pace =
    reading.limit > 0 ? projected / reading.limit : reading.used > 0 ? 1 : 0;
  const worst = Math.max(share, pace);
  const level: LimitLevel =
    worst >= LIMIT_URGENT_AT
      ? "urgent"
      : worst >= LIMIT_WARN_AT
        ? "warn"
        : "ok";
  return {
    reading,
    level,
    share,
    projected,
    pace,
    // Always above the current limit, so a request is never "+$0".
    suggested: Math.max(
      tidy(projected / LIMIT_WARN_AT),
      tidy(Math.round(reading.limit * 110) / 100),
      tidy(reading.used),
    ),
  };
};

const show = (r: LimitReading, n: number) =>
  r.unit === "$"
    ? dollars(Math.round(n * 100) / 100)
    : `${Math.round(n).toLocaleString("en-US")} ${r.unit}`.trim();

/**
 * The check-in item for a limit, or nothing under 70%. It names the
 * projection and asks for a decision; it never raises anything itself.
 */
export const limitItem = (
  status: LimitStatus,
  now: Date,
): { urgent: boolean; text: string } | undefined => {
  if (status.level === "ok") return undefined;
  const r = status.reading;
  const month = monthName(now.toISOString().slice(0, 7));
  const pct = Math.round(Math.max(status.share, status.pace) * 100);
  const base = `${r.name} is at ${show(r, r.used)} of ${show(r, r.limit)} for ${month}; at this pace it ends the month at ${show(r, status.projected)} (${pct}% of the limit).`;
  return status.level === "urgent"
    ? {
        urgent: true,
        text: `${base} Decision needed today: raise it to ${show(r, status.suggested)}, or slow work down? I'd raise it, and I've drafted the request.`,
      }
    : {
        urgent: false,
        text: `${base} I'd raise it to ${show(r, status.suggested)} before it's reached.`,
      };
};

/**
 * A request for a person to approve or submit: for a cloud quota the exact
 * increase and why. Kado never raises a cap or quota itself.
 */
export const draftLimitRequest = (
  status: LimitStatus,
  now: Date,
  where = "the organization's Kado cap",
): string => {
  const r = status.reading;
  const month = monthName(now.toISOString().slice(0, 7));
  return [
    `Request: raise ${r.name} for ${where} from ${show(r, r.limit)} to ${show(r, status.suggested)} (+${show(r, status.suggested - r.limit)}).`,
    `Why: ${show(r, r.used)} used so far in ${month}, projected ${show(r, status.projected)} by the month's end.`,
    "For a person to approve or submit; Kado changes nothing itself.",
  ].join("\n");
};

const NAMED_PRIORITY: Record<string, number> = {
  critical: 0,
  urgent: 0,
  high: 1,
  "high-priority": 1,
  medium: 2,
  normal: 2,
  low: 3,
};

const DEFAULT_BLOCKED_LABELS = new Set([
  "blocked",
  "kado:needs-help",
  "status:blocked",
  "status/blocked",
]);

export const normalizeLogin = (login: string): string =>
  login
    .trim()
    .replace(/^@/, "")
    .replace(/\[bot\]$/i, "")
    .toLowerCase();

/** What blocks an issue, as GitHub's `/dependencies/blocked_by` API lists it. */
export const BlockedByList = z.array(
  z.object({
    number: z.number(),
    state: z.string(),
    state_reason: z.string().nullish(),
    repository_url: z.string().optional(),
    pull_request: z.object({ merged_at: z.string().nullish() }).optional(),
  }),
);

/**
 * Parse GitHub's `/dependencies/blocked_by` payload unconditionally (fail-closed
 * on malformed non-array payloads) into all refs, open refs, and landed refs.
 */
export const parseBlockedBy = (
  raw: unknown,
  fallbackOwnerRepo: string,
): {
  readonly refs: Array<string>;
  readonly open: Array<string>;
  readonly landed: Set<string>;
} => {
  const refs: Array<string> = [];
  const open: Array<string> = [];
  const landed = new Set<string>();

  for (const b of BlockedByList.parse(raw)) {
    const where = b.repository_url?.split("/repos/")[1] ?? fallbackOwnerRepo;
    const ref = `${where}#${b.number}`;
    const done = b.pull_request
      ? Boolean(b.pull_request.merged_at)
      : b.state === "closed" && b.state_reason !== "not_planned";
    refs.push(ref);

    if (done) {
      landed.add(ref);
    } else {
      open.push(ref);
    }
  }

  return { refs, open, landed };
};

/** Open wait reasons derived from a task's `waiting` record, if any. */
export const taskOpenWaits = (
  task:
    { readonly waiting?: { readonly on?: ReadonlyArray<string> } } | undefined,
): Array<string> => {
  if (!task?.waiting) {
    return [];
  }

  return task.waiting.on?.length
    ? [...task.waiting.on]
    : ["waiting_for_answer"];
};

const labelPriority = (raw: string): number => {
  const label = raw.trim().toLowerCase();
  if (!label) {
    return Number.POSITIVE_INFINITY;
  }

  const directP = /^p(\d+)$/.exec(label);
  if (directP) {
    return Number(directP[1]);
  }

  if (label in NAMED_PRIORITY) {
    return NAMED_PRIORITY[label];
  }

  const prefixed = /^priority\s*[:/-]\s*(.+)$/.exec(label);
  if (!prefixed) {
    return Number.POSITIVE_INFINITY;
  }

  const value = prefixed[1].trim();
  const numeric = /^p?(\d+)$/.exec(value);
  if (numeric) {
    return Number(numeric[1]);
  }

  return value in NAMED_PRIORITY
    ? NAMED_PRIORITY[value]
    : Number.POSITIVE_INFINITY;
};

/**
 * Priority rank for a label set: lower numbers sort first (0 is highest),
 * and cards without a priority label sort after all prioritized ones.
 */
export const priorityRank = (labels: ReadonlyArray<string>): number => {
  let best = Number.POSITIVE_INFINITY;

  for (const raw of labels) {
    best = Math.min(best, labelPriority(raw));
  }

  return best;
};

export interface ReplenishCandidateInput {
  readonly contentId: string;
  readonly itemId: string;
  /** Issue reference, e.g. "acme/app#12". */
  readonly ref: string;
  readonly number: number;
  readonly title: string;
  /** Issue body; missing or whitespace-only marks the card unscoped. */
  readonly body?: string | null;
  readonly state?: string;
  readonly column?: string;
  readonly labels: ReadonlyArray<string>;
  readonly assignees: ReadonlyArray<string>;
  /** Open blocking issue/PR refs (from `blocked_by` or task waits). */
  readonly openWaitsOn?: ReadonlyArray<string>;
}

export interface SelectReplenishmentInput {
  readonly policy: ReplenishPolicy | undefined;
  readonly readyCount: number;
  /** Remaining WIP slots (`limit - used`), or `Infinity` when unlimited. */
  readonly idleWipSlots: number;
  readonly overBudget: boolean;
  /** Logins belonging to Kado so human assignees can be distinguished. */
  readonly kadoLogins?: ReadonlyArray<string>;
  /** Board-specific blocked label(s) checked alongside built-in defaults. */
  readonly blockedLabels?: ReadonlyArray<string>;
  readonly candidates: ReadonlyArray<ReplenishCandidateInput>;
}

export interface ReplenishCandidate {
  readonly contentId: string;
  readonly itemId: string;
  readonly ref: string;
  readonly number: number;
  readonly title: string;
  readonly fromColumn: string;
  readonly priority: number;
}

export interface ReplenishmentProposal {
  readonly board: string;
  readonly targetColumn: string;
  readonly readyCount: number;
  readonly targetReadyCount: number;
  readonly candidates: ReadonlyArray<ReplenishCandidate>;
}

export interface ReplenishmentMove extends ReplenishCandidate {
  readonly board: string;
  readonly targetColumn: string;
}

export interface ReplenishmentSweepResult {
  readonly moved: ReadonlyArray<ReplenishmentMove>;
  readonly proposed: ReadonlyArray<ReplenishmentProposal>;
}

const buildBlockedSet = (
  extra: ReadonlyArray<string> | undefined,
): Set<string> => {
  const blocked = new Set(DEFAULT_BLOCKED_LABELS);

  for (const label of extra ?? []) {
    const key = label.trim().toLowerCase();
    if (key) {
      blocked.add(key);
    }
  }

  return blocked;
};

const buildKadoSet = (
  kadoLogins: ReadonlyArray<string> | undefined,
): Set<string> =>
  new Set((kadoLogins ?? []).map(normalizeLogin).filter(Boolean));

const isUnblockedAndUnowned = (
  card: Pick<
    ReplenishCandidateInput,
    "state" | "labels" | "assignees" | "openWaitsOn"
  >,
  blocked: ReadonlySet<string>,
  kado: ReadonlySet<string>,
): boolean => {
  if (card.state !== undefined && card.state.toUpperCase() !== "OPEN") {
    return false;
  }

  if (card.openWaitsOn?.length) {
    return false;
  }

  if (card.labels.some((l) => blocked.has(l.trim().toLowerCase()))) {
    return false;
  }

  return !card.assignees.some((a) => {
    const login = normalizeLogin(a);
    return Boolean(login) && !kado.has(login);
  });
};

/**
 * Whether a card sitting in a ready column counts toward `readyCount`: open,
 * unblocked, and not assigned to a person.
 */
export const isReadyCardEligible = (
  card: Pick<
    ReplenishCandidateInput,
    "state" | "labels" | "assignees" | "openWaitsOn"
  >,
  opts: {
    readonly kadoLogins?: ReadonlyArray<string>;
    readonly blockedLabels?: ReadonlyArray<string>;
  } = {},
): boolean =>
  isUnblockedAndUnowned(
    card,
    buildBlockedSet(opts.blockedLabels),
    buildKadoSet(opts.kadoLogins),
  );

type RankedCandidate = ReplenishCandidate & { readonly fromIndex: number };

const compareRankedCandidates = (
  a: RankedCandidate,
  b: RankedCandidate,
): number => {
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }

  if (a.fromIndex !== b.fromIndex) {
    return a.fromIndex - b.fromIndex;
  }

  if (a.number !== b.number) {
    return a.number - b.number;
  }

  const byRef = a.ref.toLowerCase().localeCompare(b.ref.toLowerCase());
  if (byRef !== 0) {
    return byRef;
  }

  return a.contentId.localeCompare(b.contentId);
};

const deduplicateRanked = (
  sorted: ReadonlyArray<RankedCandidate>,
): Array<ReplenishCandidate> => {
  const seenContent = new Set<string>();
  const seenItem = new Set<string>();
  const unique: Array<ReplenishCandidate> = [];

  for (const { fromIndex: _fi, ...candidate } of sorted) {
    if (
      seenContent.has(candidate.contentId) ||
      seenItem.has(candidate.itemId)
    ) {
      continue;
    }

    seenContent.add(candidate.contentId);
    seenItem.add(candidate.itemId);
    unique.push(candidate);
  }

  return unique;
};

/**
 * Select eligible backlog cards to replenish a board's first ready column.
 * Returns [] when replenishment is unset, the ready column is already at
 * target, WIP has no idle slots, or the organization is over budget.
 */
export const selectReplenishmentCandidates = (
  input: SelectReplenishmentInput,
): Array<ReplenishCandidate> => {
  const { policy, readyCount, idleWipSlots, overBudget } = input;
  if (!policy || overBudget || !(idleWipSlots > 0)) {
    return [];
  }

  const needed = Math.max(0, policy.targetReadyCount - Math.max(0, readyCount));
  const cap = Math.min(
    needed,
    idleWipSlots,
    policy.maxPerSweep ?? Number.POSITIVE_INFINITY,
  );
  if (!(cap > 0)) {
    return [];
  }

  const fromOrder = new Map<string, number>();
  for (const col of policy.from) {
    const key = col.trim().toLowerCase();
    if (key && !fromOrder.has(key)) {
      fromOrder.set(key, fromOrder.size);
    }
  }
  if (fromOrder.size === 0) {
    return [];
  }

  const blocked = buildBlockedSet(input.blockedLabels);
  const kado = buildKadoSet(input.kadoLogins);
  const eligible: Array<RankedCandidate> = [];

  for (const card of input.candidates) {
    const fromColumn = card.column?.trim();
    const fromIndex = fromColumn
      ? fromOrder.get(fromColumn.toLowerCase())
      : undefined;
    if (fromColumn === undefined || fromIndex === undefined) {
      continue;
    }

    if (!card.title.trim() || !card.body?.trim()) {
      continue;
    }

    if (!isUnblockedAndUnowned(card, blocked, kado)) {
      continue;
    }

    eligible.push({
      contentId: card.contentId,
      itemId: card.itemId,
      ref: card.ref,
      number: card.number,
      title: card.title,
      fromColumn,
      priority: priorityRank(card.labels),
      fromIndex,
    });
  }

  const sorted = eligible.toSorted(compareRankedCandidates);
  return deduplicateRanked(sorted).slice(0, Math.floor(cap));
};

export const REPLENISH_MARKER = "<!-- kado:replenish -->";

/** Concise audit note posted on an issue moved by auto-replenishment. */
export const replenishmentAuditNote = (args: {
  readonly board: string;
  readonly fromColumn: string;
  readonly targetColumn: string;
  readonly readyCount: number;
  readonly targetReadyCount: number;
  readonly idleWipSlots: number;
}): string => {
  const wip = Number.isFinite(args.idleWipSlots)
    ? `${args.idleWipSlots} idle WIP slot${args.idleWipSlots === 1 ? "" : "s"}`
    : "WIP open";
  return [
    REPLENISH_MARKER,
    `Moved from \`${args.fromColumn}\` to \`${args.targetColumn}\` on ${args.board} (ready ${args.readyCount}/${args.targetReadyCount}, ${wip}).`,
  ].join("\n");
};

/** Concise check-in summary string for a proposed batch promotion. */
export const replenishmentProposalDetail = (
  proposal: ReplenishmentProposal,
): string =>
  `to ${proposal.targetColumn} (${proposal.readyCount}/${proposal.targetReadyCount}): ${proposal.candidates.map((c) => c.ref).join(", ")}`;

/**
 * Returns the detail string to record for a `replenish_propose` check-in
 * action, or undefined when the most recent recorded action is already identical.
 */
export const nextReplenishProposalDetail = (
  latestAction:
    { readonly action: string; readonly detail?: string } | undefined,
  proposal: ReplenishmentProposal,
): string | undefined => {
  const detail = replenishmentProposalDetail(proposal);
  if (
    latestAction?.action === "replenish_propose" &&
    latestAction.detail === detail.slice(0, 300)
  ) {
    return undefined;
  }

  return detail;
};
