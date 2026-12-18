import { parseGfl } from "@graphlabshq/gfl";
import {
  readGfl,
  readGflRegistryTriggers,
  resolveVersion,
} from "@kado/protocol";
import { afterEach, describe, expect, it } from "bun:test";
import { parseOrgWorkflows } from "../src/roles";
import { useGflReader } from "../src/workflows/gfl";
import { installGfl, readGflText } from "../src/workflows/gfl-loader";

const TEXT = `diagram [blueprint] :design-brief "Design brief":
  swimlanes:
    - "Designer"
    - "Reviewer"
  inputs: {
    .audience: :string
  }
  outputs: {
    .design-brief: :markdown
  }
  variables: {
    .provider: :acme
    .input-audience: "operations"
  }
  model:
    1. [task] "Draft the brief" @designer --> 2
    2. [decision] "Approve this brief?" @reviewer :yes--> 3 :no--> 1:
      no-label: revise
    3. [milestone] "Brief accepted" @reviewer
`;

afterEach(() => useGflReader(undefined));

describe("the hosted GFL loader", () => {
  it("reads GFL text into the stored workflow object", () => {
    const w = readGflText(TEXT);
    expect(w.key).toBe("design-brief");
    expect(w.swimlanes).toEqual([{ name: "Designer" }, { name: "Reviewer" }]);
    const read = readGfl(w);
    if ("error" in read) throw new Error(read.error);
    expect(read.engine).toMatchObject({
      kind: "provider",
      provider: "acme",
      inputs: { audience: "operations" },
    });
    expect(read.expected).toEqual({
      kind: "artifact",
      artifact: "design-brief",
      format: "markdown",
    });
    expect(read.lanes.map((l) => l.role)).toEqual(["designer", "reviewer"]);
    expect(read.steps.map((s) => s.role)).toEqual([
      "designer",
      "reviewer",
      "reviewer",
    ]);
    expect(read.steps[1].next.map((e) => e.label)).toEqual(["yes", "revise"]);
  });

  it("rejects undeclared @swimlane annotations from GFL text after normalizing node.lane", () => {
    const bad = TEXT.replace("@designer", "@stranger");
    const w = readGflText(bad);
    expect(w.model[0]).not.toHaveProperty("lane");
    expect(w.model[0].swimlane).toBe("stranger");
    const read = readGfl(w);
    expect("error" in read && read.error).toContain('swimlane "stranger"');
  });

  it("stores a registered version as the object, not the text", () => {
    installGfl();
    const read = parseOrgWorkflows(
      JSON.stringify({
        workflows: [
          { name: "design-brief", versions: [{ version: "1", gfl: TEXT }] },
        ],
      }),
    );
    if ("error" in read) throw new Error(read.error);
    const version = read.config.workflows[0].versions[0];
    expect(version.gfl).toBeUndefined();
    expect(resolveVersion(read.config.workflows[0])?.start).toBe("1");
  });

  it("names what's wrong with text it can't run", () => {
    installGfl();
    const bad = TEXT.replace("[task]", "[report]");
    const read = parseOrgWorkflows(
      JSON.stringify({
        workflows: [
          { name: "design-brief", versions: [{ version: "1", gfl: bad }] },
        ],
      }),
    );
    expect(read).toHaveProperty("error");
    expect(JSON.stringify(read)).toContain("[report]");
  });

  it("preserves parsed node action, contracts, and variables from real GFL text", () => {
    const rich = `diagram [blueprint] :ooda-sample "OODA sample":
  swimlanes:
    - "Agent"
  outputs: {
    .code: :change
  }
  variables: {
    .engine: :kado
    .max-cycles: 3
  }
  model:
    1. [task] "Observe" @agent --> 2:
      action:
        in-progress:
          calls: "kado:observe"
      variables: {
        .phase: "observe"
        .writes: "deny"
      }
    2. [milestone] "Done" @agent
`;
    const w = readGflText(rich);
    expect(w.variables).toMatchObject({ ".engine": ":kado", ".max-cycles": 3 });
    const read = readGfl(w);
    if ("error" in read) throw new Error(read.error);
    expect(read.variables).toMatchObject({
      ".engine": ":kado",
      ".max-cycles": 3,
    });
    expect(read.steps[0].variables).toMatchObject({
      ".phase": "observe",
      ".writes": "deny",
    });
    expect(read.steps[0].action?.calls).toBe('"kado:observe"');
    expect(read.steps[0].actions).toHaveLength(1);
  });

  it("fails closed on misspelled GFL keys instead of silently ignoring them (S-03)", () => {
    const misspelled = `diagram [blueprint] :ooda-typo "OODA typo":
  swimlanes:
    - "Agent"
  model:
    1. [task] "Observe" @agent --> 2:
      acton:
        in-progress:
          calls: "kado:observe"
      varables: {
        .phase: "observe"
      }
      permisions: "deny"
    2. [milestone] "Done" @agent
`;
    expect(() => readGflText(misspelled)).toThrow(
      /unknown key '(acton|varables|permisions)'/,
    );
    installGfl();
    const parsed = parseOrgWorkflows(
      JSON.stringify({
        workflows: [
          { name: "ooda-typo", versions: [{ version: "1", gfl: misspelled }] },
        ],
      }),
    );
    expect(parsed).toHaveProperty("error");
    expect(JSON.stringify(parsed)).toContain("unknown key 'acton'");
  });
});

describe("GFL triggers through @graphlabshq/gfl", () => {
  const diagram = `diagram :checkin "Check in":
  type: :workflow

`;
  const body = (flags: string) => `trigger :daily "Daily check-in":
  trigger-type: :diagram
${flags}  schedule:
    schedule-type: :interval
    interval: :daily
    timezone: "Europe/London"
  calls: :checkin
`;

  it("reads a scheduled trigger from real GFL text", () => {
    const r = readGflRegistryTriggers(
      parseGfl(diagram + body("  active: true\n  auto-start: true\n")),
    );
    expect(r.problems).toEqual([]);
    expect(r.triggers).toEqual([
      {
        id: "daily",
        name: "Daily check-in",
        triggerType: "diagram",
        active: true,
        autoStart: true,
        schedule: {
          scheduleType: "interval",
          interval: "daily",
          timezone: "Europe/London",
        },
        calls: "checkin",
      },
    ]);
  });

  it("warns on a bare flag line, which 0.1.0 reads as an empty trigger", () => {
    const r = readGflRegistryTriggers(
      parseGfl(diagram + body("  active\n  auto-start\n")),
    );
    expect(r.triggers).toEqual([]);
    expect(r.problems).toEqual([
      expect.objectContaining({ trigger: "daily", severity: "warning" }),
    ]);
  });
});
