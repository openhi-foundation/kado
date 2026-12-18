import { describe, expect, it } from "bun:test";
import {
  qaCommentBody,
  qaReportOf,
  qaTargetLines,
  qaVerdict,
} from "../src/github/qa";

const json = (value: unknown) =>
  `Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

describe("QA report outcomes", () => {
  it("accept product failure, blocker and not-verified names and keep the evidence", () => {
    const report = qaReportOf(
      json({
        summary: "Verdict",
        commit: "abc1234def",
        environment: "dev at abc1234",
        links: ["https://github.com/o/r/actions/runs/1", "not a link"],
        steps: [
          { step: "1. Owner exports", result: "pass", evidence: "ci" },
          {
            step: "2. Viewer denied",
            result: "product-failure",
            evidence: "live",
          },
          {
            step: "3. Audit record",
            result: "Blocker",
            blocker: "No test data",
          },
          {
            step: "4. Slack message",
            result: "not verified",
            evidence: "mock",
          },
          { step: "5. Bogus", result: "maybe" },
        ],
      }),
    );
    expect(report.steps.map((s) => s.result)).toEqual([
      "pass",
      "fail",
      "blocked",
      "not-verified",
      "not-verified",
    ]);
    expect(report.steps[4].note).toContain("maybe");
    expect(report.steps[0].evidence).toBe("ci");
    expect(report.links).toEqual(["https://github.com/o/r/actions/runs/1"]);
    expect(report.commit).toBe("abc1234def");
  });

  it("start with a verdict, name the tested commit and environment, and group one blocker once", () => {
    const body = qaCommentBody({
      report: qaReportOf(
        json({
          summary: "Blocked by the dataset.",
          commit: "abc1234def",
          environment: "dev",
          steps: [
            "Open export",
            "Download live",
            "Download preview",
            "Reason prompt",
          ].map((step) => ({
            step,
            result: "blocked",
            blocker:
              "The dev workspace has no forms and fixtures aren't authorized",
          })),
          needs: ["Add the dev origin to the QA fixture origins"],
        }),
      ),
      screenshots: [],
    });
    expect(body).toContain("**Verdict: Blocked, no product failure observed");
    expect(body).toContain("Tested commit abc1234, environment dev.");
    expect(body.match(/fixtures aren't authorized/g)).toHaveLength(1);
    expect(body).toContain("  - affects: Download preview");
    expect(body).not.toContain("Product failure**:");
  });

  it("call a deployment still in progress a blocker and a real mismatch a product failure", () => {
    const blocked = qaReportOf(
      json({
        summary: "Deployment of abc1234 still in progress after 15 minutes.",
        steps: [
          {
            step: "Export works",
            result: "blocked",
            blocker: "Deployment in progress",
          },
        ],
      }),
    );
    expect(qaVerdict(blocked)).toStartWith("Blocked");
    const failed = qaReportOf(
      json({
        summary: "x",
        steps: [
          {
            step: "Viewer gets 403",
            result: "fail",
            note: "Expected 403, got 200",
          },
          { step: "Other", result: "blocked", blocker: "no docker" },
        ],
      }),
    );
    expect(qaVerdict(failed)).toBe("Product failure in 1 of 2 steps");
  });
});

describe("QA targets in the task", () => {
  it("lists targets and setup, and forbids test data without a configured origin", () => {
    expect(qaTargetLines(undefined).join("\n")).toContain(
      "No origin is configured for test data",
    );
    const lines = qaTargetLines({
      origins: [],
      targets: [
        {
          name: "api",
          kind: "api",
          origin: "https://api.dev.example.com",
          description: "form export",
        },
      ],
      setup: ["bun install", "bun run build"],
      fixtureOrigins: ["https://dev.example.com"],
    }).join("\n");
    expect(lines).toContain(
      "- api (api): https://api.dev.example.com. form export",
    );
    expect(lines).toContain("- `bun run build`");
    expect(lines).toContain(
      "Test data may be created only at: https://dev.example.com",
    );
  });
});
