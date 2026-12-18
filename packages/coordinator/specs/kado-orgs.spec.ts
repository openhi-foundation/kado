import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  BoardSettings,
  OrgSettings,
  PROTOCOL_VERSION,
  type LeaseRef,
  type MigrationReport,
  type OrgSpend,
  type Usage,
  parseRoleFile,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  figmaTokenOf,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  MemorySecretValues,
  OrgMemory,
  Router,
  SecretStore,
  sendBudgetNotices,
  startDynamoDbLocal,
  type DynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const claimAll = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const ROLE = `---
description: Draws screens
size: medium
---
Draw the screens.`;

const setup = async () => {
  const tableName = `kado-orgs-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date("2026-11-20T12:00:00.000Z");
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    now: () => now,
  });
  const values = new MemorySecretValues();
  const secrets = new SecretStore(
    client,
    tableName,
    values,
    () => now,
    coordinator.kadoOrgs,
  );
  const memory = new OrgMemory(
    client,
    tableName,
    () => now,
    coordinator.kadoOrgs,
  );
  const { code } = await coordinator.createGrant();
  const { token } = await coordinator.enroll({
    grant: code,
    machineName: "cloud",
    platform: "linux",
    versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
  });
  const worker = await coordinator.authenticateWorker(token);
  let deliveries = 0;
  const tick = () => {
    now = new Date(now.getTime() + 1000);
  };
  const queue = (repository: string) => {
    tick();
    return coordinator.createTask({
      source: { kind: "operator", deliveryId: `d${++deliveries}` },
      title: "Fix it",
      instructions: "{}",
      repository,
    });
  };
  const result = (lease: LeaseRef, usage?: Usage) => ({
    ...lease,
    outcome: { kind: "no_changes" as const, summary: "done" },
    provenance: {
      agent: "fake",
      workerId: worker.workerId,
      workerVersion: "0",
    },
    ...(usage ? { usage } : {}),
  });
  const run = async (repository: string, costUsd: number) => {
    const { assignmentId } = await queue(repository);
    const claim = await coordinator.claim(worker, claimAll);
    expect(claim.assignment?.assignmentId).toBe(assignmentId);
    await coordinator.reportResult(
      worker,
      assignmentId,
      result(
        {
          attemptId: claim.lease!.attemptId,
          generation: claim.lease!.generation,
        },
        { costUsd },
      ),
    );
  };
  /** A Kado org of two GitHub organizations and a Slack workspace. */
  const mercury = async () => {
    await coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    await coordinator.connectKadoOrg(
      "mercury",
      { provider: "slack", accountId: "T1" },
      "admin",
    );
    for (const login of ["acme", "globex"]) {
      await coordinator.connectKadoOrg(
        "mercury",
        { provider: "github", accountId: login },
        "admin",
      );
    }
  };
  /** A record as it sat before Kado orgs, under a GitHub organization. */
  const legacy = (item: Record<string, unknown>) =>
    client.send(new PutCommand({ TableName: tableName, Item: item }));
  const admin = (method: string, path: string, body?: unknown) =>
    new Router({ coordinator, adminToken: async () => "admin-secret" }).handle({
      method,
      path,
      headers: { authorization: "Bearer admin-secret" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    coordinator,
    secrets,
    values,
    memory,
    worker,
    queue,
    run,
    mercury,
    legacy,
    admin,
    setNow: (at: string) => {
      now = new Date(at);
    },
  };
};

describe("Kado orgs", () => {
  it("sums the cap across its GitHub organizations and holds work in either", async () => {
    const s = await setup();
    await s.mercury();
    await s.coordinator.setMonthlyCap("mercury", 10);
    await s.run("acme/app", 6);
    await s.run("globex/site", 4);
    const spend = await s.coordinator.orgSpend("globex");
    expect(spend).toMatchObject({
      org: "mercury",
      name: "Mercury",
      costUsd: 10,
      runs: 2,
      capUsd: 10,
      percent: 100,
    });
    expect(spend.githubOrgs).toEqual([
      { org: "acme", costUsd: 6, runs: 1 },
      { org: "globex", costUsd: 4, runs: 1 },
    ]);
    // At the cap, new work in either GitHub organization is held.
    const a = await s.queue("acme/app");
    const g = await s.queue("globex/site");
    expect((await s.coordinator.claim(s.worker, claimAll)).assignment).toBe(
      null,
    );
    for (const { assignmentId } of [a, g]) {
      expect(
        (await s.coordinator.getAssignment(assignmentId))?.heldAt,
      ).toBeDefined();
    }
    // An organization outside it isn't held.
    const other = await s.queue("initech/app");
    expect(
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
    ).toBe(other.assignmentId);
    // Raising the Kado org's cap, by either name, lets both go.
    await s.coordinator.setMonthlyCap("acme", 50);
    const released = [
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
    ];
    expect(released).toEqual([a.assignmentId, g.assignmentId]);
    // Spend lists the Kado org once, not each GitHub organization.
    await s.run("initech/app", 1);
    const all = await s.coordinator.listSpend();
    expect(all.map((x) => x.org)).toEqual(["initech", "mercury"]);
  });

  it("sends a spend notice once per Kado org, in its check-in channel", async () => {
    const s = await setup();
    await s.mercury();
    await s.coordinator.setMonthlyCap("mercury", 10);
    const meta = { projectId: "P", fieldId: "F", options: {} };
    for (const board of ["acme/1", "globex/2"]) {
      await s.coordinator.putBoard(
        board,
        BoardSettings.parse({ checkin: { team: "T1", channel: "C1" } }),
        meta,
      );
    }
    const posts: Array<string> = [];
    const post = async (_team: string, _channel: string, text: string) => {
      posts.push(text);
      return true;
    };
    await s.run("acme/app", 5);
    await s.run("globex/site", 4);
    expect(await sendBudgetNotices(s.coordinator, post, () => undefined)).toBe(
      1,
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Mercury has used $9 of its $10");
    await s.run("globex/site", 1);
    expect(await sendBudgetNotices(s.coordinator, post, () => undefined)).toBe(
      1,
    );
    expect(posts).toHaveLength(2);
    expect(await sendBudgetNotices(s.coordinator, post, () => undefined)).toBe(
      0,
    );
  });

  it("applies roles, models and settings set once to every GitHub organization", async () => {
    const s = await setup();
    await s.mercury();
    await s.coordinator.putOrgRole("acme", "designer", ROLE, "admin");
    await s.coordinator.putOrgModels(
      "mercury",
      "settings:\n  labelPrefix: 'kado:'\n",
      "admin",
    );
    await s.coordinator.putOrgSettings("globex", {
      timeZone: "America/Los_Angeles",
      days: ["mon", "tue"],
      start: "08:00",
      end: "16:00",
      checkinEveryHours: 3,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
    });
    for (const ref of ["acme", "globex", "mercury"]) {
      expect(
        (await s.coordinator.orgRoles(ref)).roles.some(
          (r) => r.name === "designer",
        ),
      ).toBe(true);
      expect(await s.coordinator.labelPrefix(ref)).toBe("kado:");
      expect((await s.coordinator.getOrgSettings(ref)).timeZone).toBe(
        "America/Los_Angeles",
      );
    }
    // Removing it through one GitHub organization removes it for both.
    expect(await s.coordinator.removeOrgRole("globex", "designer")).toBe(true);
    expect(await s.coordinator.getOrgRole("acme", "designer")).toBeUndefined();
  });

  it("lets QA runs in either GitHub organization use a login set once", async () => {
    const s = await setup();
    await s.mercury();
    await s.secrets.set("acme", "staging", {
      fields: { username: "qa@example.com", password: "pw-123456" },
      createdBy: "admin",
    });
    for (const ref of ["acme", "globex", "mercury"]) {
      expect(await s.secrets.values(ref)).toEqual([
        {
          name: "staging",
          fields: { username: "qa@example.com", password: "pw-123456" },
        },
      ]);
    }
    expect((await s.secrets.list("globex"))[0]).toMatchObject({
      owner: "mercury",
      name: "staging",
      fields: ["password", "username"],
    });
    // Its value sits under the Kado org, never in the table.
    expect(await s.values.get("korg/mercury/staging")).toBeDefined();
    expect(await s.secrets.remove("globex", "staging")).toBe(true);
    expect(await s.secrets.values("acme")).toEqual([]);
  });

  it("keeps notes about the whole Kado org on it, and repository notes where they were", async () => {
    const s = await setup();
    await s.mercury();
    const wide = await s.memory.add("acme", {
      kind: "area",
      subject: "billing",
      text: "Sam owns billing everywhere",
    });
    expect(wide.owner).toBe("mercury");
    const repo = await s.memory.add("globex", {
      kind: "flaky",
      subject: "e2e",
      repository: "site",
      text: "e2e flakes",
    });
    expect(repo.owner).toBe("globex");
    expect((await s.memory.list("globex")).map((n) => n.id)).toEqual([
      wide.id,
      repo.id,
    ]);
    expect((await s.memory.list("acme")).map((n) => n.id)).toEqual([wide.id]);
    // A repository note needs its GitHub organization when the Kado org has two.
    await expect(
      s.memory.add("mercury", {
        kind: "flaky",
        subject: "e2e",
        repository: "site",
        text: "x",
      }),
    ).rejects.toThrow("more than one GitHub organization");
    await s.memory.remove("globex", wide.id);
    expect(await s.memory.get("acme", wide.id)).toBeUndefined();
  });

  it("lets a GitHub organization and a Slack workspace join one Kado org at most", async () => {
    const s = await setup();
    await s.mercury();
    await s.coordinator.kadoOrgs.create({ id: "openhi", name: "OpenHI" });
    await expect(
      s.coordinator.connectKadoOrg(
        "openhi",
        { provider: "github", accountId: "ACME" },
        "admin",
      ),
    ).rejects.toThrow("acme belongs to another Kado org");
    await expect(
      s.coordinator.connectKadoOrg(
        "openhi",
        { provider: "slack", accountId: "T1" },
        "admin",
      ),
    ).rejects.toThrow("belongs to another Kado org");
    // One Slack workspace per Kado org.
    await expect(
      s.coordinator.connectKadoOrg(
        "mercury",
        { provider: "slack", accountId: "T2" },
        "admin",
      ),
    ).rejects.toThrow("one per Kado org");
    // Connecting again changes nothing.
    const again = await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "github", accountId: "acme" },
      "someone-else",
    );
    expect(again.connectedBy).toBe("admin");
    // Once disconnected, it can join another.
    await s.coordinator.disconnectKadoOrg("mercury", "github", "acme");
    await s.coordinator.connectKadoOrg(
      "openhi",
      { provider: "github", accountId: "acme" },
      "admin",
    );
    expect((await s.coordinator.kadoOrgFor({ githubOwner: "acme" })).id).toBe(
      "openhi",
    );
    // Connecting a GitHub organization links it to the Kado org's workspace.
    expect((await s.coordinator.getOrgLink("globex"))?.team).toBe("T1");
    expect((await s.coordinator.getOrgLink("acme"))?.team).toBeUndefined();
  });

  it("stops resolving a revoked GitHub organization to its Kado org", async () => {
    const s = await setup();
    await s.mercury();
    expect(
      (await s.coordinator.kadoOrgFor({ githubOwner: "acme" })).seeded,
    ).toBe(true);
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "github", accountId: "acme", status: "revoked" },
      "admin",
    );
    s.coordinator.kadoOrgs.forget();
    expect(
      await s.coordinator.kadoOrgFor({ githubOwner: "acme" }),
    ).toMatchObject({ id: "acme", seeded: false, githubOrgs: ["acme"] });
  });

  it("leaves a GitHub organization no Kado org claims as it was", async () => {
    const s = await setup();
    const scope = await s.coordinator.kadoOrgFor({ githubOwner: "Initech" });
    expect(scope).toMatchObject({
      id: "initech",
      seeded: false,
      githubOrgs: ["initech"],
      pk: "ORG#initech",
    });
    await s.coordinator.setMonthlyCap("initech", 5);
    await s.coordinator.putOrgRole("initech", "designer", ROLE);
    await s.secrets.set("initech", "staging", {
      fields: { password: "pw-123456" },
      createdBy: "admin",
    });
    // Where it always kept them.
    expect(await s.values.get("initech/staging")).toBeDefined();
    expect(await s.coordinator.orgSpend("initech")).toMatchObject({
      org: "initech",
      capUsd: 5,
      defaultCap: false,
    });
    expect((await s.coordinator.orgSpend("initech")).name).toBeUndefined();
    expect(await s.coordinator.getOrgRole("initech", "designer")).toMatchObject(
      { owner: "initech" },
    );
  });

  it("makes the workspace's Kado org on the first link and adds to it after", async () => {
    const s = await setup();
    await s.coordinator.putSlackWorkspace("T9", {
      name: "Team Nine",
      owners: ["acme"],
    });
    await s.coordinator.linkOrg("globex", "T9", "dana");
    const scope = await s.coordinator.kadoOrgFor({ slackTeam: "T9" });
    expect(scope).toMatchObject({
      id: "team-nine",
      name: "Team Nine",
      slackTeam: "T9",
    });
    // The workspace's earlier organization joined with it.
    expect([...scope!.githubOrgs].sort()).toEqual(["acme", "globex"]);
    await s.coordinator.linkOrg("initech", "T9", "dana");
    expect(
      (await s.coordinator.kadoOrgFor({ githubOwner: "initech" })).id,
    ).toBe("team-nine");
    // Another workspace can't take one of its organizations.
    await s.coordinator.putSlackWorkspace("T8", { owners: [] });
    await expect(s.coordinator.linkOrg("acme", "T8", "x")).rejects.toThrow(
      "acme belongs to another Kado org",
    );
  });

  it("moves a GitHub organization's place in the Kado org with moveOwner", async () => {
    const s = await setup();
    await s.coordinator.linkOrg("alice", "T1", "alice");
    await s.coordinator.linkOrg("acme", "T1", "alice");
    const before = await s.coordinator.kadoOrgFor({ slackTeam: "T1" });
    await s.coordinator.moveOwner("alice", "acme", "T1");
    const after = await s.coordinator.kadoOrgFor({ id: before!.id });
    expect(after.githubOrgs).toEqual(["acme"]);
    expect(
      (await s.coordinator.kadoOrgFor({ githubOwner: "alice" })).seeded,
    ).toBe(false);
  });

  it("treats case-only moveOwner as a no-op without wiping the partition", async () => {
    const s = await setup();
    await s.coordinator.linkOrg("acme", "T1", "alice");
    await s.coordinator.putOrgSettings(
      "acme",
      OrgSettings.parse({ timeZone: "Europe/London" }),
    );
    await s.memory.learn("acme", {
      kind: "flaky",
      repository: "app",
      subject: "e2e",
      ref: "acme/app#5@abc",
    });

    expect(await s.coordinator.moveOwner("Acme", "acme", "T1")).toBe(0);
    expect((await s.coordinator.getOrgSettings("acme")).timeZone).toBe(
      "Europe/London",
    );
    expect((await s.memory.list("acme")).map((n) => n.subject)).toEqual([
      "e2e",
    ]);
    expect((await s.coordinator.getOrgLink("acme"))?.team).toBe("T1");
    expect(
      (await s.coordinator.kadoOrgFor({ slackTeam: "T1" }))?.githubOrgs,
    ).toEqual(["acme"]);
    expect((await s.coordinator.getSlackWorkspace("T1"))?.owners).toEqual([
      "acme",
    ]);
    await expect(
      s.coordinator.moveOwner("Acme", "acme", "T2"),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("does not copy or report retired settings keys when migrating", async () => {
    const s = await setup();
    await s.coordinator.putSlackWorkspace("T1", {
      name: "Mercury",
      owners: ["acme", "globex"],
    });
    await s.legacy({
      pk: "ORGLINK#acme",
      sk: "ORGLINK",
      type: "org_link",
      org: "acme",
      team: "T1",
      linkedBy: "dana",
      linkedAt: "2026-10-01T00:00:00.000Z",
    });
    for (const [owner, retired, at] of [
      ["acme", "a", "2026-10-02T00:00:00.000Z"],
      ["globex", "b", "2026-10-05T00:00:00.000Z"],
    ] as const) {
      await s.legacy({
        pk: `ORG#${owner}`,
        sk: "SETTINGS",
        type: "org_settings",
        owner,
        settings: { timeZone: "Europe/London", retiredKnob: retired },
        updatedAt: at,
      });
    }
    const dry = (await (
      await s.admin("POST", "/v1/admin/kado-orgs/migrate", {})
    ).body) as MigrationReport;
    expect(dry.conflicts.map((c) => c.item)).not.toContain(
      "settings.retiredKnob",
    );
    const detail = dry.steps.find((d) => d.detail.startsWith("copy settings"));
    expect(detail?.detail ?? "").not.toContain("retiredKnob");
  });

  it("migrates GitHub organizations into Kado orgs, reporting conflicts, and applies once", async () => {
    const s = await setup();
    // Before Kado orgs: one workspace linked to two organizations, each
    // with its own settings, roles, models, a login and notes.
    await s.coordinator.putSlackWorkspace("T1", {
      name: "Mercury",
      owners: ["acme", "globex"],
    });
    await s.legacy({
      pk: "ORGLINK#acme",
      sk: "ORGLINK",
      type: "org_link",
      org: "acme",
      team: "T1",
      linkedBy: "dana",
      linkedAt: "2026-10-01T00:00:00.000Z",
    });
    const settings = (timeZone: string, cap?: number) => ({
      timeZone,
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      ...(cap !== undefined ? { monthlyCapUsd: cap } : {}),
    });
    await s.legacy({
      pk: "ORG#acme",
      sk: "SETTINGS",
      type: "org_settings",
      owner: "acme",
      settings: settings("America/Chicago", 300),
      updatedAt: "2026-10-02T00:00:00.000Z",
    });
    await s.legacy({
      pk: "ORG#globex",
      sk: "SETTINGS",
      type: "org_settings",
      owner: "globex",
      settings: settings("Europe/London"),
      updatedAt: "2026-10-05T00:00:00.000Z",
    });
    for (const [login, text, at] of [
      ["acme", ROLE, "2026-10-01T00:00:00.000Z"],
      ["globex", ROLE.replace("Draw", "Paint"), "2026-10-03T00:00:00.000Z"],
    ] as const) {
      await s.legacy({
        pk: `ORG#${login}`,
        sk: "ROLE#designer",
        type: "org_role",
        owner: login,
        name: "designer",
        text,
        role: parseRoleFile("designer", text),
        updatedAt: at,
      });
    }
    await s.legacy({
      pk: "ORG#acme",
      sk: "SECRET#staging",
      type: "secret",
      owner: "acme",
      name: "staging",
      description: "",
      fields: ["password"],
      createdBy: "admin",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    await s.values.put("acme/staging", { password: "pw-123456" });
    await s.legacy({
      pk: "ORG#globex",
      sk: "NOTE#not_1",
      type: "note",
      id: "not_1",
      owner: "globex",
      kind: "area",
      subject: "billing",
      text: "Sam owns billing",
      source: "operator",
      status: "active",
      count: 1,
      createdAt: "2026-10-01T00:00:00.000Z",
      lastSeenAt: "2026-10-01T00:00:00.000Z",
    });
    await s.legacy({
      pk: "ORG#globex",
      sk: "NOTE#not_2",
      type: "note",
      id: "not_2",
      owner: "globex",
      kind: "flaky",
      subject: "e2e",
      repository: "site",
      text: "flakes",
      source: "operator",
      status: "active",
      count: 1,
      createdAt: "2026-10-01T00:00:00.000Z",
      lastSeenAt: "2026-10-01T00:00:00.000Z",
    });

    // The dry run says what it would do and changes nothing.
    const dry = (await (
      await s.admin("POST", "/v1/admin/kado-orgs/migrate", {})
    ).body) as MigrationReport;
    expect(dry.applied).toBe(false);
    const details = dry.steps.map((step) => step.detail);
    expect(details).toContain(
      "create mercury (Mercury) for Slack workspace T1",
    );
    expect(details).toContain("connect github acme");
    expect(details).toContain("connect github globex");
    expect(details).toContain("copy role designer from globex");
    expect(details).toContain("copy QA login staging from acme");
    expect(details).toContain("copy note not_1 from globex");
    expect(details.some((d) => d.includes("not_2"))).toBe(false);
    expect(details.find((d) => d.startsWith("copy settings"))).toContain(
      "timeZone from globex",
    );
    expect(dry.conflicts.map((c) => c.item).sort()).toEqual([
      "role designer",
      "settings.timeZone",
    ]);
    expect(
      dry.conflicts.find((c) => c.item === "settings.timeZone"),
    ).toMatchObject({
      kept: "globex",
      others: [{ from: "acme", value: '"America/Chicago"' }],
    });
    expect(await s.coordinator.kadoOrgs.get("mercury")).toBeUndefined();

    const applied = (await (
      await s.admin("POST", "/v1/admin/kado-orgs/migrate", { apply: true })
    ).body) as MigrationReport;
    expect(applied.applied).toBe(true);
    expect(applied.steps).toEqual(dry.steps);
    const scope = await s.coordinator.kadoOrgFor({ githubOwner: "acme" });
    expect(scope).toMatchObject({ id: "mercury", migrated: true });
    // The cap only acme set, the time zone globex set last.
    const merged = await s.coordinator.getOrgSettings("globex");
    expect(merged).toMatchObject({
      timeZone: "Europe/London",
      monthlyCapUsd: 300,
    });
    expect(
      (await s.coordinator.getOrgRole("acme", "designer"))?.text,
    ).toContain("Paint");
    // The login's value stays where it was, and both organizations reach it.
    expect(await s.secrets.values("globex")).toEqual([
      { name: "staging", fields: { password: "pw-123456" } },
    ]);
    expect((await s.memory.list("acme")).map((n) => n.id)).toEqual(["not_1"]);

    // Applying again does nothing new.
    const again = (await (
      await s.admin("POST", "/v1/admin/kado-orgs/migrate", { apply: true })
    ).body) as MigrationReport;
    expect(again.steps).toEqual([]);
  });

  it("takes either a Kado org id or one of its GitHub organizations in the admin API", async () => {
    const s = await setup();
    await s.mercury();
    for (const ref of ["mercury", "globex"]) {
      const shown = await s.admin("GET", `/v1/admin/kado-orgs/${ref}`);
      expect(shown.status).toBe(200);
      expect(shown.body).toMatchObject({
        id: "mercury",
        name: "Mercury",
        githubOrgs: ["acme", "globex"],
        slackTeam: "T1",
      });
      expect((shown.body as { spend: OrgSpend }).spend.org).toBe("mercury");
    }
    const cap = await s.admin("PUT", "/v1/admin/orgs/acme/cap", { usd: 42 });
    expect((cap.body as OrgSpend).org).toBe("mercury");
    const spend = await s.admin("GET", "/v1/admin/orgs/mercury/spend");
    expect((spend.body as OrgSpend).capUsd).toBe(42);
    const admins = await s.admin("PUT", "/v1/admin/kado-orgs/acme/admins", {
      add: ["Dana"],
    });
    expect(admins.body).toMatchObject({ admins: ["dana"] });
    const listed = await s.admin("GET", "/v1/admin/kado-orgs");
    expect(
      (listed.body as { orgs: Array<{ id: string }> }).orgs.map((o) => o.id),
    ).toEqual(["mercury"]);
    // A GitHub organization of its own has no Kado org to connect to.
    const refused = await s.admin(
      "PUT",
      "/v1/admin/kado-orgs/initech/connections",
      {
        provider: "github",
        accountId: "other",
      },
    );
    expect(refused.status).toBe(404);
  });
});

describe("Figma write scope on the Connection", () => {
  const scope = {
    files: ["AbCdEfGhIjKlMn"],
    projects: [],
    mode: "add" as const,
  };
  const connectFigma = async (s: Awaited<ReturnType<typeof setup>>) => {
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "figma", accountId: "figma", hasSecret: true },
      "admin",
    );
  };
  const figma = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await s.coordinator.kadoOrgs.connections("mercury")).find(
      (c) => c.provider === "figma",
    );

  it("sets the scope over PUT /figma-write, and null stops it", async () => {
    const s = await setup();
    await connectFigma(s);
    const put = await s.admin(
      "PUT",
      "/v1/admin/kado-orgs/mercury/figma-write",
      {
        scope,
      },
    );
    expect(put.status).toBe(200);
    expect((await figma(s))?.figmaWrite).toMatchObject(scope);
    await s.admin("PUT", "/v1/admin/kado-orgs/mercury/figma-write", {
      scope: null,
    });
    expect((await figma(s))?.figmaWrite).toBeUndefined();
  });

  it("refuses a scope when the org has no Figma Connection", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    const put = await s.admin(
      "PUT",
      "/v1/admin/kado-orgs/mercury/figma-write",
      {
        scope,
      },
    );
    expect(put.status).toBe(400);
  });

  it("remembers frames Kado made, without duplicates", async () => {
    const s = await setup();
    await connectFigma(s);
    await s.coordinator.kadoOrgs.addFigmaFrames("mercury", "figma", ["K:1:2"]);
    await s.coordinator.kadoOrgs.addFigmaFrames("mercury", "figma", [
      "K:1:2",
      "K:1:3",
    ]);
    expect((await figma(s))?.figmaFrames).toEqual(["K:1:2", "K:1:3"]);
    // Nothing to remember, or no Connection: no change and no error.
    await s.coordinator.kadoOrgs.addFigmaFrames("mercury", "figma", []);
    await s.coordinator.kadoOrgs.addFigmaFrames("mercury", "other", ["K:9:9"]);
    expect((await figma(s))?.figmaFrames).toEqual(["K:1:2", "K:1:3"]);
  });

  it("keeps figmaWrite and figmaFrames when the Connection is made again", async () => {
    const s = await setup();
    await connectFigma(s);
    await s.coordinator.setFigmaWrite("mercury", scope, "admin");
    await s.coordinator.kadoOrgs.addFigmaFrames("mercury", "figma", ["K:1:2"]);
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "figma", accountId: "figma", hasSecret: true },
      "admin",
    );
    expect(await figma(s)).toMatchObject({
      figmaWrite: scope,
      figmaFrames: ["K:1:2"],
    });
  });

  it("links all GitHub orgs to a Slack workspace without dropping owners", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    for (const login of ["acme", "globex", "initech"]) {
      await s.coordinator.connectKadoOrg(
        "mercury",
        { provider: "github", accountId: login },
        "admin",
      );
    }
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "slack", accountId: "T1" },
      "admin",
    );
    const ws = await s.coordinator.getSlackWorkspace("T1");
    expect(ws?.owners).toEqual(["acme", "globex", "initech"]);
  });
});

describe("Figma tokens", () => {
  it("are read for the Kado org first, then the GitHub organization's login", () => {
    expect(
      figmaTokenOf({ mercury: "figd_k", acme: "figd_a" }, "mercury", "acme"),
    ).toBe("figd_k");
    expect(figmaTokenOf({ acme: "figd_a" }, "mercury", "acme")).toBe("figd_a");
    expect(figmaTokenOf({ acme: "figd_a" }, undefined, "ACME")).toBe("figd_a");
    expect(figmaTokenOf({}, "mercury", "acme")).toBeUndefined();
  });
});
