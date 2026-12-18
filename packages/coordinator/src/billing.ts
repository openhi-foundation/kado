import {
  CostExplorerClient,
  GetCostAndUsageCommand,
} from "@aws-sdk/client-cost-explorer";

/**
 * What the provider billed for Claude model use so far in a month
 * ("YYYY-MM", UTC), in dollars; undefined when it can't say yet. Cost
 * Explorer's figure for the open month is an estimate that settles, and
 * it is the best there is: it's read again within the hour.
 */
export type MonthBill = (month: string) => Promise<number | undefined>;

/** The day after a "YYYY-MM-DD" day. */
const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

/** The first day of the month after a "YYYY-MM" month. */
const monthAfter = (month: string) => {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 10);
};

/** Gross spend: credits are a separate record type that nets charges to $0. */
export const creditExclusion = {
  Not: { Dimensions: { Key: "RECORD_TYPE" as const, Values: ["Credit"] } },
};

/**
 * The Claude models' Bedrock bill from AWS Cost Explorer, month to date:
 * the services named "Claude ... (Amazon Bedrock Edition)". The account's
 * other Bedrock charges (the image model, which Kado counts apart, and
 * anything else it runs) aren't Kado's model spend. Cost Explorer's
 * dimension filters match whole names, so the month is grouped by service
 * and the Claude groups added.
 */
export const costExplorerBill =
  (
    client: CostExplorerClient = new CostExplorerClient({
      region: "us-east-1",
    }),
    now: () => Date = () => new Date(),
  ): MonthBill =>
  async (month) => {
    const start = `${month}-01`;
    // The end is exclusive and must come after the start.
    const end = [
      monthAfter(month),
      nextDay(now().toISOString().slice(0, 10)),
    ].sort()[0];
    if (end <= start) return undefined;
    let total = 0;
    let seen = false;
    let next: string | undefined;
    do {
      const page = await client.send(
        new GetCostAndUsageCommand({
          TimePeriod: { Start: start, End: end },
          Granularity: "MONTHLY",
          Metrics: ["UnblendedCost"],
          GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
          Filter: creditExclusion,
          NextPageToken: next,
        }),
      );
      for (const result of page.ResultsByTime ?? []) {
        seen = true;
        for (const group of result.Groups ?? []) {
          const service = group.Keys?.[0] ?? "";
          if (!/^claude\b/i.test(service) || !/bedrock/i.test(service))
            continue;
          total += Number(group.Metrics?.UnblendedCost?.Amount ?? 0);
        }
      }
      next = page.NextPageToken;
    } while (next);
    return seen ? Math.round(total * 10_000) / 10_000 : undefined;
  };
