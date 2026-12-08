import { describe, expect, it } from "bun:test";
import { Coordinator } from "../src";

/** A coordinator whose repository has QA origins; no table is touched. */
const coordinatorWith = (
  read: (context: Record<string, unknown>) => Promise<Array<string>>,
) => {
  const coordinator = new Coordinator({
    client: {} as never,
    tableName: "unused",
    artifacts: {} as never,
  });
  (coordinator as unknown as { getRepository: unknown }).getRepository =
    async () => ({
      settings: { qa: { origins: ["https://dev.example.com"] } },
    });
  return coordinator.withLabelReader(read);
};

const assignment = (issueLabels?: string) => ({
  kind: "code",
  repository: "acme/app",
  source: {
    context: { issueNumber: 1, ...(issueLabels ? { issueLabels } : {}) },
  },
});

describe("a run reads the card's current labels", () => {
  it("gives a resumed run the browser once the label was added", async () => {
    const coordinator = coordinatorWith(async () => ["browser"]);
    expect(await coordinator.buildGetsBrowser(assignment())).toBe(true);
  });

  it("takes the browser away once the label was removed", async () => {
    const coordinator = coordinatorWith(async () => ["bug"]);
    expect(await coordinator.buildGetsBrowser(assignment("browser"))).toBe(
      false,
    );
  });

  it("falls back to the captured labels when GitHub can't be reached", async () => {
    const coordinator = coordinatorWith(async () => {
      throw new Error("down");
    });
    expect(await coordinator.buildGetsBrowser(assignment("browser"))).toBe(
      true,
    );
    expect(await coordinator.buildGetsBrowser(assignment())).toBe(false);
  });
});
