import type { OrgSpend } from "@kado/protocol";
import type { BoardRecord } from "./substrate/types/boards";
import { DEFAULT_MONTHLY_CAP_USD, orgOf } from "./substrate/utils/strings";

export { DEFAULT_MONTHLY_CAP_USD, orgOf };

/** Share of the cap at which Kado warns, once a month. */
export const WARN_AT = 0.8;

/** The outbox reason for a hold line on a held GitHub issue. */
export const BUDGET_HOLD = "budget_hold";

/** The calendar month a moment falls in, "YYYY-MM" in UTC. */
export const monthOf = (at: Date): string => at.toISOString().slice(0, 7);

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** "November", for a "YYYY-MM" month. */
export const monthName = (month: string): string =>
  MONTHS[Number(month.slice(5, 7)) - 1] ?? month;

/** "December 1", the day after a "YYYY-MM" month ends. */
export const nextMonthStart = (month: string): string =>
  `${MONTHS[Number(month.slice(5, 7)) % 12]} 1`;

/** "$100" or "$12.50". */
export const dollars = (usd: number): string =>
  Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;

/** Whether spend has reached the cap; a cap of 0 holds everything. */
export const atCap = (spend: Pick<OrgSpend, "costUsd" | "capUsd">) =>
  spend.costUsd >= spend.capUsd;

/** What people call a Kado org in a notice: its name, else its id. */
const who = (spend: Pick<OrgSpend, "org" | "name">) => spend.name ?? spend.org;

/** The status line on a held GitHub issue. */
export const holdLine = (
  spend: Pick<OrgSpend, "org" | "name" | "capUsd" | "month">,
) =>
  `Holding: ${who(spend)} has used its ${dollars(spend.capUsd)} Kado budget for ${monthName(spend.month)}. I'll start when the cap is raised or on ${nextMonthStart(spend.month)}.`;

/** The once-a-month warning at 80% of the cap. */
export const warningText = (spend: OrgSpend) =>
  `${who(spend)} has used ${dollars(Math.round(spend.costUsd * 100) / 100)} of its ${dollars(spend.capUsd)} Kado budget for ${monthName(spend.month)} (${spend.percent}%). At the cap I'll hold new work until the cap is raised or ${nextMonthStart(spend.month)}; conversations keep going.`;

/** The once-a-month notice at the cap. */
export const capText = (spend: OrgSpend) =>
  `${who(spend)} has used its ${dollars(spend.capUsd)} Kado budget for ${monthName(spend.month)}. I'm holding new work until the cap is raised or ${nextMonthStart(spend.month)}. Runs already going will finish, and I'll still answer here.`;

/** How far apart Kado's figure and the provider's bill may be before the bill wins. */
export const RECONCILE_TOLERANCE = 0.05;

/** What comparing Kado's figure for a period with the provider's bill found. */
export interface DayGap {
  readonly kadoUsd: number;
  readonly billUsd: number;
  /** Bill minus Kado's figure; negative when Kado counted more. */
  readonly gapUsd: number;
  /** The gap as a share of the larger figure, 0 to 1. */
  readonly gapShare: number;
  /** Whether they differ by more than the tolerance. */
  readonly exceeded: boolean;
  /** What caps use for the period: the higher figure when they differ by more than the tolerance, else Kado's. */
  readonly useUsd: number;
}

/**
 * Compare Kado's figure for a month so far with the provider's bill for it. Past 5%
 * apart, the gap is recorded and the higher of the two is what caps use.
 */
export const dayGap = (kadoUsd: number, billUsd: number): DayGap => {
  const larger = Math.max(kadoUsd, billUsd);
  const gapUsd = billUsd - kadoUsd;
  const gapShare = larger > 0 ? Math.abs(gapUsd) / larger : 0;
  const exceeded = gapShare > RECONCILE_TOLERANCE;
  return {
    kadoUsd,
    billUsd,
    gapUsd,
    gapShare,
    exceeded,
    useUsd: exceeded ? larger : kadoUsd,
  };
};

/** Posts a message in a Slack channel; false when it can't. */
export type ChannelPost = (
  team: string,
  channel: string,
  text: string,
) => Promise<boolean>;

/** Coordinator slice needed to collect and route monthly budget notices. */
export interface BudgetNoticeSource {
  dueBudgetNotices(): Promise<
    ReadonlyArray<{ readonly kind: "warn" | "cap"; readonly spend: OrgSpend }>
  >;
  listBoards(): Promise<ReadonlyArray<BoardRecord>>;
}

/**
 * Warn each Kado org once a month at 80% of its cap and once at the cap,
 * in the Slack channels Kado checks in on its GitHub organizations' boards
 * in, each channel once however many of its GitHub organizations spent. Each notice
 * is taken (recorded) before it's posted, so it never goes out twice; one
 * that couldn't be posted is logged. Run by the scheduled backstop.
 * Returns how many notices went out.
 */
export const sendBudgetNotices = async (
  coordinator: BudgetNoticeSource,
  post: ChannelPost,
  log: (line: Record<string, unknown>) => void = (line) =>
    console.log(JSON.stringify(line)),
): Promise<number> => {
  let sent = 0;
  for (const notice of await coordinator.dueBudgetNotices()) {
    const text =
      notice.kind === "cap" ? capText(notice.spend) : warningText(notice.spend);
    const channels = await checkinChannels(
      coordinator,
      notice.spend.githubOrgs?.map((g) => g.org) ?? [notice.spend.org],
    );
    let posted = 0;
    for (const { team, channel } of channels) {
      try {
        if (await post(team, channel, text)) posted++;
      } catch (error) {
        log({
          msg: "kado.budget_notice_failed",
          org: notice.spend.org,
          channel,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    log({
      msg: "kado.budget_notice",
      org: notice.spend.org,
      kind: notice.kind,
      percent: notice.spend.percent,
      channels: posted,
    });
    if (posted) sent++;
  }
  return sent;
};

/** The Slack channels Kado checks in on these GitHub organizations' boards in. */
const checkinChannels = async (
  coordinator: Pick<BudgetNoticeSource, "listBoards">,
  orgs: ReadonlyArray<string>,
) => {
  const found = new Map<string, { team: string; channel: string }>();
  for (const board of await coordinator.listBoards()) {
    const checkin = board.settings.checkin;
    if (!checkin?.enabled || !orgs.includes(orgOf(board.board))) continue;
    found.set(`${checkin.team}/${checkin.channel}`, {
      team: checkin.team,
      channel: checkin.channel,
    });
  }
  return [...found.values()];
};
