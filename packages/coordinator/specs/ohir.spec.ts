import type { OrgNote } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { EXTENSION, fromResources, toResources, validate } from "../src";

const base: OrgNote = {
  id: "not_1",
  owner: "acme",
  kind: "goal",
  subject: "reliability",
  text: "Ship with no failed deploys",
  source: "operator",
  status: "active",
  count: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastSeenAt: "2026-12-01T00:00:00.000Z",
};

describe("statements as OHIR resources", () => {
  it("stores a goal as a Goal about the organization", () => {
    const r = toResources({ ...base, by: "sam" });
    expect(r.statement).toMatchObject({
      resourceType: "Goal",
      lifecycleStatus: "active",
      description: { text: base.text },
      subject: { identifier: { value: "acme" } },
      expressedBy: { identifier: { value: "sam" } },
    });
    expect(r.people.map((p) => p.identifier?.[0].value)).toEqual(["sam"]);
    expect(r.organization.name).toBe("acme");
  });

  it("stores an owner as Basic naming a Person or a Group", () => {
    const person = toResources({
      ...base,
      kind: "owner",
      subject: "packages/cli",
      text: "@sam approves changes",
    });
    expect(person.statement).toMatchObject({
      resourceType: "Basic",
      code: { coding: [{ code: "owner" }] },
      extension: expect.arrayContaining([
        expect.objectContaining({
          url: EXTENSION.party,
          valueReference: expect.objectContaining({ type: "Person" }),
        }),
        { url: EXTENSION.role, valueString: "approver" },
        { url: EXTENSION.scope, valueString: "packages/cli" },
      ]),
    });
    expect(person.people.map((p) => p.resourceType)).toEqual(["Person"]);
    const team = toResources({
      ...base,
      kind: "owner",
      subject: "release board",
      text: "@acme/release owns it",
    });
    expect(team.statement).toMatchObject({
      resourceType: "Basic",
      extension: expect.arrayContaining([
        expect.objectContaining({
          url: EXTENSION.party,
          valueReference: expect.objectContaining({ type: "Group" }),
        }),
        { url: EXTENSION.role, valueString: "owner" },
      ]),
    });
    expect(team.teams).toMatchObject([
      { resourceType: "Group", name: "acme/release" },
    ]);
  });

  it("stores constraints and decisions as Basic with a Kado code", () => {
    for (const kind of ["constraint", "decision"] as const) {
      const r = toResources({ ...base, kind, supersedes: "not_0" });
      expect(r.statement).toMatchObject({
        resourceType: "Basic",
        code: { coding: [{ code: kind }] },
      });
      expect(fromResources(r)).toMatchObject({ kind, supersedes: "not_0" });
    }
  });

  it("keeps who said it, where, the run and Kado's part in the Provenance", () => {
    const note: OrgNote = {
      ...base,
      kind: "decision",
      source: "kado",
      by: "sam",
      said: "https://github.com/acme/app/issues/1#issuecomment-2",
      run: "run_9",
    };
    const r = toResources(note);
    expect(r.provenance.agent.map((a) => a.type?.coding?.[0].code)).toEqual([
      "author",
      "assembler",
    ]);
    expect(r.provenance.entity?.[0].what.reference).toBe(note.said);
    expect(fromResources(r)).toEqual(note);
  });

  it("round trips a proposal and rejects invalid resources", () => {
    const note: OrgNote = { ...base, source: "agent", status: "proposed" };
    const r = toResources(note);
    expect(r.statement).toMatchObject({ lifecycleStatus: "proposed" });
    expect(fromResources(r)).toEqual(note);
    expect(() => validate({ statement: { resourceType: "Basic" } })).toThrow();
    expect(() => validate({})).toThrow();
  });
});
