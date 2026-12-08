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
