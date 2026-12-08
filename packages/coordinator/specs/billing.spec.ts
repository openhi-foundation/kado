import { describe, expect, it } from "bun:test";
import { costExplorerBill } from "../src/billing";

describe("costExplorerBill", () => {
  const group = (service: string, amount: string) => ({
    Keys: [service],
    Metrics: { UnblendedCost: { Amount: amount } },
  });
  const client = (estimated: boolean, requests: Array<any> = []) =>
    ({
      send: async (command: any) => {
        requests.push(command.input);
        return {
          ResultsByTime: [
            {
              Estimated: estimated,
              Groups: [
                group("Claude Sonnet 4.5 (Amazon Bedrock Edition)", "12.5"),
                group("Claude Haiku 4.5 (Amazon Bedrock Edition)", "2"),
                // Not Claude: the image model, and other services.
                group("Amazon Bedrock", "40"),
                group("Amazon Nova Canvas (Amazon Bedrock Edition)", "9"),
                group("Amazon Elastic Compute Cloud - Compute", "100"),
              ],
            },
          ],
        };
      },
    }) as any;
  const now = () => new Date("2026-11-20T10:00:00Z");

  it("adds the Claude models' Bedrock charges, month to date, and nothing else", async () => {
    const requests: Array<any> = [];
    expect(
      await costExplorerBill(client(false, requests), now)("2026-11"),
    ).toBe(14.5);
    expect(requests[0].TimePeriod).toEqual({
      Start: "2026-11-01",
      End: "2026-11-21",
    });
  });

  it("accepts the estimate Cost Explorer gives for the open month", async () => {
    expect(await costExplorerBill(client(true), now)("2026-11")).toBe(14.5);
  });

  it("ends a finished month at its last day", async () => {
    const requests: Array<any> = [];
    await costExplorerBill(client(false, requests), () => new Date("2026-12-02T01:00:00Z"))(
      "2026-11",
    );
    expect(requests[0].TimePeriod).toEqual({
      Start: "2026-11-01",
      End: "2026-12-01",
    });
  });
});
