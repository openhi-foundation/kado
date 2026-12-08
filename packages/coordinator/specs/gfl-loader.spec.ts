import { readGfl, resolveVersion } from "@kado/protocol";
import { afterEach, describe, expect, it } from "bun:test";
import { parseOrgWorkflows } from "../src/roles";
import { useGflReader } from "../src/workflows";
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
    expect(read.steps[1].next.map((e) => e.label)).toEqual(["yes", "revise"]);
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
});
