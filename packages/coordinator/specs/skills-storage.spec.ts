import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SKILL_TOTAL_BYTES_MAX, SKILLS_PER_ORG_MAX } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  kadoOrgPk,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
  type DynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const setup = async () => {
  const handle = await build();
  return handle.coordinator;
};

const build = async () => {
  const tableName = `kado-skills-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-"))),
    now: () => new Date("2026-11-20T12:00:00.000Z"),
  });
  return { coordinator, client, tableName };
};

const inline = (name: string, content = "# x") => ({
  name,
  description: "d",
  source: {
    kind: "inline" as const,
    files: [{ path: "SKILL.md", content }],
  },
});

describe("org skill storage", () => {
  it("puts, lists, gets and removes per org", async () => {
    const c = await setup();
    await c.putOrgSkill("acme", inline("b-skill"));
    await c.putOrgSkill("acme", inline("a-skill"));
    await c.putOrgSkill("globex", inline("other"));

    expect((await c.listOrgSkills("acme")).map((s) => s.name)).toEqual([
      "a-skill",
      "b-skill",
    ]);
    expect((await c.getOrgSkill("acme", "a-skill"))?.updatedAt).toBe(
      "2026-11-20T12:00:00.000Z",
    );
    expect(await c.getOrgSkill("globex", "a-skill")).toBeUndefined();
    expect(await c.removeOrgSkill("acme", "a-skill")).toBe(true);
    expect(await c.removeOrgSkill("acme", "a-skill")).toBe(false);
    expect((await c.listOrgSkills("acme")).map((s) => s.name)).toEqual([
      "b-skill",
    ]);
  });

  it("stores a bundle at the size cap", async () => {
    const c = await setup();
    const filler = "é".repeat(
      Math.floor((SKILL_TOTAL_BYTES_MAX - 200) / 2 / 3),
    );
    const files = [0, 1, 2].map((i) => ({
      path: `f${i}.md`,
      content: filler,
    }));
    await c.putOrgSkill("acme", {
      name: "big",
      description: "d",
      source: {
        kind: "inline",
        files: [{ path: "SKILL.md", content: "# x" }, ...files],
      },
    });
    expect((await c.getOrgSkill("acme", "big"))?.source.kind).toBe("inline");
  });

  it("keeps at most one org's worth of skills", async () => {
    const c = await setup();
    for (let i = 0; i < SKILLS_PER_ORG_MAX; i++) {
      await c.putOrgSkill("acme", inline(`s-${i}`));
    }
    await expect(c.putOrgSkill("acme", inline("one-more"))).rejects.toThrow(
      /already has/,
    );
    // replacing one is still fine
    await c.putOrgSkill("acme", inline("s-0", "# changed"));
    expect(await c.listOrgSkills("acme")).toHaveLength(SKILLS_PER_ORG_MAX);
  });

  it("counts and lists across more than one 1 MB query page", async () => {
    const c = await setup();
    const chunk = "x".repeat(80_000);
    const bulky = (name: string) => ({
      ...inline(name),
      source: {
        kind: "inline" as const,
        files: [
          { path: "SKILL.md", content: "# x" },
          ...[0, 1, 2].map((n) => ({ path: `f${n}.md`, content: chunk })),
        ],
      },
    });
    for (let i = 0; i < 6; i++) await c.putOrgSkill("acme", bulky(`b-${i}`));
    expect(await c.listOrgSkills("acme")).toHaveLength(6);
    for (let i = 6; i < SKILLS_PER_ORG_MAX; i++) {
      await c.putOrgSkill("acme", inline(`b-${i}`, "# x"));
    }
    await expect(c.putOrgSkill("acme", inline("over"))).rejects.toThrow(
      /already has/,
    );
  }, 60_000);

  it("refuses a skill whose stored size is over the cap, and bad records as 400", async () => {
    const c = await setup();
    const big = "x".repeat(1024);
    const metadata = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`k${i}`, big]),
    );
    await expect(
      c.putOrgSkill("acme", {
        ...inline("fat", "x".repeat(SKILL_TOTAL_BYTES_MAX - 1000)),
        metadata,
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      c.putOrgSkill("acme", { ...inline("odd"), description: "" }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await c.listOrgSkills("acme")).toEqual([]);
  });

  it("moves skills along with roles on kado org migrate", async () => {
    const { coordinator, client, tableName } = await build();
    await coordinator.putOrgSkill("acme", inline("forms"));
    await coordinator.putOrgSkill("beta", inline("forms", "# different"));
    await coordinator.putSlackWorkspace("T1", {
      name: "Mercury",
      owners: ["acme", "beta"],
    });
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: "ORGLINK#acme",
          sk: "ORGLINK",
          type: "org_link",
          org: "acme",
          team: "T1",
          linkedBy: "dana",
          linkedAt: "2026-10-01T00:00:00.000Z",
        },
      }),
    );
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: "ORGLINK#beta",
          sk: "ORGLINK",
          type: "org_link",
          org: "beta",
          team: "T1",
          linkedBy: "dana",
          linkedAt: "2026-10-01T00:00:00.000Z",
        },
      }),
    );
    const report = await coordinator.migrateKadoOrgs(true);
    expect(
      report.steps.find((st) => st.detail.includes("skill forms")),
    ).toMatchObject({ action: "skill" });
    expect(report.conflicts.map((cf) => cf.item)).toContain("skill forms");
    const { Item } = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: kadoOrgPk("mercury"), sk: "SKILL#forms" },
      }),
    );
    expect(Item?.name).toBe("forms");
  });

  it("does not copy skills past the per-org cap on migrate", async () => {
    const { coordinator, client, tableName } = await build();
    for (let i = 0; i < SKILLS_PER_ORG_MAX; i++) {
      await coordinator.putOrgSkill("acme", inline(`a-${i}`));
      await coordinator.putOrgSkill("beta", inline(`b-${i}`));
    }
    await coordinator.putSlackWorkspace("T1", {
      name: "Mercury",
      owners: ["acme", "beta"],
    });
    for (const org of ["acme", "beta"]) {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: `ORGLINK#${org}`,
            sk: "ORGLINK",
            type: "org_link",
            org,
            team: "T1",
            linkedBy: "dana",
            linkedAt: "2026-10-01T00:00:00.000Z",
          },
        }),
      );
    }
    const report = await coordinator.migrateKadoOrgs(true);
    expect(report.steps.filter((st) => st.action === "skill")).toHaveLength(
      SKILLS_PER_ORG_MAX,
    );
    expect(
      report.conflicts.filter((cf) => cf.item.startsWith("skill ")),
    ).toHaveLength(SKILLS_PER_ORG_MAX);
  }, 60_000);
});
