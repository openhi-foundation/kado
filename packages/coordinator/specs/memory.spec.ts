import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { PROTOCOL_VERSION, type LeaseRef } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  compactionTask,
  Coordinator,
  createDocumentClient,
  createTable,
  digestOf,
  FileArtifactStore,
  key,
  kadoOrgPk,
  LOCAL_AWS_CONFIG,
  MemoryDeliveryTarget,
  notesOf,
  spoken,
  OrgMemory,
  RECENT_NOTES,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type MemberCheck,
  type WorkerRecord,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const setup = async () => {
  const tableName = `kado-memory-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date("2026-10-27T12:00:00.000Z");
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const clock = () => now;
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    now: clock,
  });
  const memory = new OrgMemory(client, tableName, clock);
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const enrollWorker = async (
    kind: "laptop" | "cloud" = "cloud",
  ): Promise<WorkerRecord> => {
    const { code } = await coordinator.createGrant();
    const { token } = await coordinator.enroll({
      grant: code,
      machineName: kind,
      platform: "linux",
      kind,
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    return coordinator.authenticateWorker(token);
  };
  const row = async (owner: string, id: string) =>
    (
      await client.send(
        new GetCommand({ TableName: tableName, Key: key.note(owner, id) }),
      )
    ).Item as Record<string, any>;
  return {
    coordinator,
    memory,
    advance,
    enrollWorker,
    client,
    tableName,
    row,
  };
};

const everyone: MemberCheck = async () => true;
const without =
  (...gone: Array<string>): MemberCheck =>
  async (_owner, login) =>
    !gone.includes(login.toLowerCase());

const claimAll = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const leaseOf = (
  claim: Awaited<ReturnType<Coordinator["claim"]>>,
): LeaseRef => ({
  attemptId: claim.lease!.attemptId,
  generation: claim.lease!.generation,
});

describe("what agents write", () => {
  it("takes Note lines out of the summary as proposals", () => {
    expect(
      notesOf(
        "Fixed it.\n\nNote: area `packages/cli` - @sam owns the CLI\nNote: person @Ana - knows the deploy\nDecision: fix - it broke",
      ),
    ).toEqual({
      notes: [
        {
          kind: "area",
          subject: "packages/cli",
          text: "@sam owns the CLI",
        },
        { kind: "person", subject: "Ana", text: "knows the deploy" },
      ],
      reviewers: [],
      setup: [],
      waitingOn: [],
      notRun: [],
      summary: "Fixed it.\n\nDecision: fix - it broke",
    });
    expect(notesOf("Nothing to note.")).toEqual({
      notes: [],
      reviewers: [],
      setup: [],
      waitingOn: [],
      notRun: [],
      summary: "Nothing to note.",
    });
  });

  it("takes Reviewer lines out of the summary, with why", () => {
    expect(
      notesOf(
        "Moved the retry into the client.\n\nReviewer: @sam - wrote the retry logic\nReviewer: acme/platform\n",
      ),
    ).toEqual({
      notes: [],
      reviewers: [
        { login: "sam", why: "wrote the retry logic" },
        { login: "acme/platform", why: "" },
      ],
      setup: [],
      waitingOn: [],
      notRun: [],
      summary: "Moved the retry into the client.",
    });
  });

  it("takes Setup lines out of the summary, for the team to declare", () => {
    expect(
      notesOf(
        "Synced core and ran the specs.\n\nSetup: mise use clojure@1.12 - make build_sync needs the Clojure CLI\nSetup: sudo apt-get install -y libvips\n",
      ),
    ).toMatchObject({
      setup: [
        "mise use clojure@1.12 - make build_sync needs the Clojure CLI",
        "sudo apt-get install -y libvips",
      ],
      waitingOn: [],
      notRun: [],
      summary: "Synced core and ran the specs.",
    });
  });

  it("keeps a resumed run's reply out of the PR's summary", () => {
    expect(
      notesOf(
        "Wrote docs/design-handoff.md: what a worker can read and the reference package.\n\nReply: No permission change is needed, only the install.\nThe Figma token is separate.\n\nReviewer: @drake - asked for it",
      ),
    ).toMatchObject({
      reply:
        "No permission change is needed, only the install.\nThe Figma token is separate.",
      reviewers: [{ login: "drake" }],
      summary:
        "Wrote docs/design-handoff.md: what a worker can read and the reference package.",
    });
  });

  it("keeps a run's corrected PR description out of its reply", () => {
    expect(
      notesOf(
        "Fixed both overlays.\n\nPR description: Moves the pin to 5b39549b.\n\n- Adds providers.\nPoint 1: fixed - the env op",
      ),
    ).toMatchObject({
      description: "Moves the pin to 5b39549b.\n\n- Adds providers.",
      summary: "Fixed both overlays.\n\nPoint 1: fixed - the env op",
    });
  });

  it("takes a fenced description without the line about it", () => {
    expect(
      notesOf(
        "Updated the ADR.\n\nPR description: the Summary should now read as follows. The PR body itself isn't in this checkout.\n\n```\n## Summary\n\n- Adds the decision record.\n\nCloses #39\n```",
      ).description,
    ).toBe("## Summary\n\n- Adds the decision record.\n\nCloses #39");
    expect(
      notesOf("PR description:\n```markdown\nMoves the pin.\n```").description,
    ).toBe("Moves the pin.");
  });

  it("keeps a description's own code block", () => {
    const own =
      "## Summary\n\n- Adds a flag:\n\n```\nkado repo set --related\n```";
    expect(notesOf(`PR description: ${own}`).description).toBe(own);
    const after = "Moves the pin.\n\n```\nmake sync\n```\n\nThen redeploy.";
    expect(notesOf(`PR description: ${after}`).description).toBe(after);
  });

  it("only takes a Reply: marker, not a sentence starting with Reply", () => {
    const text = "Reply when you're ready.\nI'll wait for the design.";
    expect(notesOf(text)).toEqual({
      notes: [],
      reviewers: [],
      setup: [],
      waitingOn: [],
      notRun: [],
      summary: text,
    });
    expect(spoken("Done.\n\n**Reply:** Yes, that's covered.")).toBe(
      "Done.\n\nYes, that's covered.",
    );
  });

  it("reads the digest after the last Digest line", () => {
    expect(digestOf("Thinking.\n\nDigest:\n@sam helps.\n`e2e` flakes.")).toBe(
      "@sam helps.\n`e2e` flakes.",
    );
    expect(digestOf("Digest: one line")).toBe("one line");
    expect(digestOf("no digest")).toBeUndefined();
  });
});

describe("organization notes", () => {
  it("counts a learned fact once per event", async () => {
    const { memory, advance } = await setup();
    const fact = {
      kind: "person" as const,
      role: "helper" as const,
      repository: "app",
      subject: "sam",
      ref: "acme/app#1",
    };
    expect(await memory.learn("acme", fact)).toBe(true);
    expect(await memory.learn("acme", fact)).toBe(false);
    advance(60_000);
    expect(await memory.learn("acme", { ...fact, ref: "acme/app#2" })).toBe(
      true,
    );
    const [note] = await memory.list("acme");
    expect(note).toMatchObject({
      kind: "person",
      role: "helper",
      subject: "sam",
      source: "learned",
      status: "active",
      count: 2,
      lastSeenAt: "2026-10-27T12:01:00.000Z",
    });
  });

  it("calls a check flaky only after it passed on a rerun twice", async () => {
    const { memory } = await setup();
    const flake = (ref: string) =>
      memory.learn("acme", {
        kind: "flaky",
        repository: "app",
        subject: "e2e",
        ref,
      });
    await flake("acme/app#1@a");
    expect((await memory.view("acme", "app")).recent).toHaveLength(0);
    await flake("acme/app#2@b");
    expect((await memory.render("acme", "app")).includes("`e2e`")).toBe(true);
    await memory.unlearn("acme", {
      kind: "flaky",
      repository: "app",
      subject: "e2e",
    });
    expect(await memory.list("acme")).toHaveLength(0);
  });

  it("gives agents curated notes, the recent learned ones, and the digest", async () => {
    const { memory, advance } = await setup();
    await memory.add("acme", {
      kind: "area",
      subject: "infra",
      repository: "app",
      text: "@ops owns the deploy",
    });
    await memory.add("acme", {
      kind: "area",
      subject: "billing",
      repository: "other",
      text: "not this repository",
    });
    for (let i = 0; i < RECENT_NOTES + 3; i++) {
      advance(60_000);
      await memory.learn("acme", {
        kind: "person",
        role: "reviewer",
        repository: "app",
        subject: `dev${i}`,
        ref: `acme/app#${i}`,
      });
    }
    await memory.putDigest(
      "acme",
      "app",
      "@dev0 used to review.\n@gone helped once.",
      "2026-10-27T12:00:00.000Z",
    );
    const view = await memory.view("acme", "app", without("gone"));
    expect(view.curated.map((n) => n.subject)).toEqual(["infra"]);
    expect(view.recent).toHaveLength(RECENT_NOTES);
    expect(view.recent[0].subject).toBe(`dev${RECENT_NOTES + 2}`);
    expect(view.older.map((n) => n.subject)).toEqual(["dev2", "dev1", "dev0"]);
    expect(view.digest?.text).toBe("@dev0 used to review.");

    const text = await memory.render("acme", "app", without("gone"));
    expect(text).toContain("## About this organization");
    expect(text).toContain("`infra`: @ops owns the deploy");
    expect(text).not.toContain("billing");
    expect(text).toContain("@dev17 reviews or merges Kado's PRs here");
    expect(text).not.toContain("@dev0 reviews");
    expect(text).toContain("Earlier, summarized:");
    expect(text).not.toContain("@gone");
    expect(text).toContain("kado-notes --repo app");
    expect(text).toContain("Note: area");

    // The lookup still has every note, the older ones included.
    const all = await memory.lookup("acme", { repository: "app" }, everyone);
    expect(all.some((n) => n.line.startsWith("@dev0 reviews"))).toBe(true);
    const one = await memory.lookup("acme", { subject: "@dev3" }, everyone);
    expect(one.map((n) => n.line)).toEqual([
      expect.stringContaining("@dev3 reviews"),
    ]);
  });

  it("leaves out people who left, and forgets them on request", async () => {
    const { memory } = await setup();
    await memory.learn("acme", {
      kind: "person",
      role: "helper",
      repository: "app",
      subject: "sam",
      ref: "r1",
    });
    await memory.add("acme", {
      kind: "area",
      subject: "cli",
      text: "ask @sam",
    });
    await memory.add("acme", {
      kind: "area",
      subject: "web",
      text: "ask @ana",
    });
    const view = await memory.view("acme", "app", without("sam"));
    expect(view.recent).toHaveLength(0);
    expect(await memory.forget("acme", "Sam")).toBe(2);
    expect((await memory.list("acme")).map((n) => n.subject)).toEqual(["web"]);
  });

  it("keeps proposals aside until an operator accepts them", async () => {
    const { memory } = await setup();
    const proposal = {
      kind: "flaky" as const,
      subject: "e2e",
      text: "times out on cold starts",
    };
    expect(await memory.propose("acme", "app", proposal, "asg/att#0")).toBe(
      true,
    );
    expect(await memory.propose("acme", "app", proposal, "asg/att#0")).toBe(
      false,
    );
    const [proposed] = await memory.list("acme");
    expect(proposed.status).toBe("proposed");
    expect((await memory.view("acme", "app")).curated).toHaveLength(0);

    await memory.accept("acme", proposed.id);
    expect((await memory.view("acme", "app")).curated).toHaveLength(1);
    await expect(memory.accept("acme", proposed.id)).rejects.toThrow(
      "no proposal",
    );

    await memory.propose("acme", "app", proposal, "asg/att#1");
    const second = (await memory.list("acme")).find(
      (n) => n.status === "proposed",
    )!;
    await memory.reject("acme", second.id);
    expect(await memory.list("acme")).toHaveLength(1);
  });
});

describe("statements' OHIR resources", () => {
  it("carry the new status after a proposal is accepted", async () => {
    const { memory, row } = await setup();
    await memory.propose(
      "acme",
      undefined,
      { kind: "goal", subject: "reliability", text: "No failed deploys" },
      "asg/att#0",
    );
    const [proposed] = await memory.list("acme");
    expect((await row("acme", proposed.id)).resources.statement).toMatchObject({
      lifecycleStatus: "proposed",
    });
    await memory.accept("acme", proposed.id);
    const stored = await row("acme", proposed.id);
    expect(stored.status).toBe("active");
    expect(stored.resources.statement.lifecycleStatus).toBe("active");
    expect(stored.resources.statement.description.text).toBe(
      "No failed deploys",
    );
  });

  it("read the row's status when the stored resources are stale", async () => {
    const { memory, client, tableName, row } = await setup();
    await memory.propose(
      "acme",
      undefined,
      { kind: "goal", subject: "reliability", text: "No failed deploys" },
      "asg/att#0",
    );
    const [proposed] = await memory.list("acme");
    await memory.accept("acme", proposed.id);
    const stored = await row("acme", proposed.id);
    stored.resources.statement.lifecycleStatus = "proposed";
    await client.send(new PutCommand({ TableName: tableName, Item: stored }));
    const [note] = await memory.list("acme");
    expect(note.status).toBe("active");
  });

  it("carry the new owner after kado org migrate", async () => {
    const { memory, coordinator, client, tableName } = await setup();
    await memory.add("acme", {
      kind: "goal",
      subject: "reliability",
      text: "No failed deploys",
    });
    const [note] = await memory.list("acme");
    await coordinator.putSlackWorkspace("T1", {
      name: "Mercury",
      owners: ["acme"],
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
    await coordinator.migrateKadoOrgs(true);
    const { Item } = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: kadoOrgPk("mercury"), sk: `NOTE#${note.id}` },
      }),
    );
    expect(Item?.owner).toBe("mercury");
    expect(Item?.resources.organization.identifier[0].value).toBe("mercury");
    expect(Item?.resources.organization.name).toBe("mercury");
    expect(Item?.resources.statement.subject.reference).toBe(
      "Organization/gh-mercury",
    );
    expect(Item?.resources.provenance.agent[0].who.reference).toBe(
      "Organization/gh-mercury",
    );
  });
});

describe("compaction", () => {
  const fill = async (memory: OrgMemory, advance: (ms: number) => void) => {
    for (let i = 0; i < RECENT_NOTES + 2; i++) {
      advance(60_000);
      await memory.learn("acme", {
        kind: "person",
        role: "helper",
        repository: "app",
        subject: `dev${i}`,
        ref: `acme/app#${i}`,
      });
    }
  };

  const runCompaction = async (
    ctx: Awaited<ReturnType<typeof setup>>,
    summary: string,
  ) => {
    const { coordinator, memory, enrollWorker } = ctx;
    const [due] = await memory.compactions();
    await coordinator.createTask(compactionTask(due, "2026-10-27"));

    // Laptops never take it; they only run work in their own clones.
    const laptop = await enrollWorker("laptop");
    expect(
      (
        await coordinator.claim(laptop, {
          ...claimAll,
          anyRepository: false,
          repositories: ["acme/app"],
        })
      ).assignment,
    ).toBeNull();

    const cloud = await enrollWorker("cloud");
    const claim = await coordinator.claim(cloud, claimAll);
    expect(claim.assignment?.kind).toBe("compact");
    expect(claim.assignment?.instructions).toContain("- @dev0 helped");
    const lease = leaseOf(claim);
    await coordinator.start(cloud, claim.assignment!.assignmentId, lease);
    await coordinator.reportResult(cloud, claim.assignment!.assignmentId, {
      ...lease,
      outcome: { kind: "no_changes", summary },
      provenance: {
        agent: "fake",
        workerId: cloud.workerId,
        workerVersion: "0.1.0",
      },
    });
    const target = new MemoryDeliveryTarget(
      coordinator,
      memory,
      everyone,
      () => undefined,
    );
    for (const record of await coordinator.pendingOutbox()) {
      if (record.source.kind === "memory") await target.deliver(record);
    }
  };

  it("folds older learned notes into a digest an agent writes", async () => {
    const ctx = await setup();
    await fill(ctx.memory, ctx.advance);
    const [due] = await ctx.memory.compactions();
    expect(due.older.map((n) => n.subject)).toEqual(["dev1", "dev0"]);

    await runCompaction(
      ctx,
      "Read them.\n\nDigest:\n@dev0 and @dev1 helped early on.",
    );
    const view = await ctx.memory.view("acme", "app");
    expect(view.digest?.text).toBe("@dev0 and @dev1 helped early on.");
    expect(await ctx.memory.compactions()).toHaveLength(0);
  });

  it("keeps the old digest when the new one names someone not in the notes", async () => {
    const ctx = await setup();
    await fill(ctx.memory, ctx.advance);
    await runCompaction(ctx, "Digest:\n@dev0 and @mallory helped.");
    expect((await ctx.memory.view("acme", "app")).digest).toBeUndefined();
  });

  it("reverts to the previous digest", async () => {
    const { memory } = await setup();
    await memory.putDigest("acme", "app", "first", "t1");
    await memory.putDigest("acme", "app", "second", "t2");
    expect((await memory.revertDigest("acme", "app"))?.text).toBe("first");
    expect((await memory.view("acme", "app")).digest?.text).toBe("first");
    expect(await memory.revertDigest("acme", "app")).toBeUndefined();
    expect((await memory.view("acme", "app")).digest).toBeUndefined();
  });
});

describe("the notes lookup", () => {
  it("answers for the assignment's organization only while its lease lasts", async () => {
    const { coordinator, memory, enrollWorker } = await setup();
    await memory.add("acme", {
      kind: "person",
      subject: "sam",
      repository: "app",
      text: "owns the API",
    });
    await memory.add("other", {
      kind: "person",
      subject: "eve",
      text: "someone else's",
    });
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      memory,
      members: everyone,
    });
    await coordinator.createTask({
      source: { kind: "operator", deliveryId: "d1" },
      title: "Fix it",
      instructions: "",
      repository: "acme/app",
    });
    const worker = await enrollWorker("cloud");
    const claim = await coordinator.claim(worker, claimAll);
    const token = claim.notesToken!;
    expect(token.startsWith("kno_")).toBe(true);

    const ask = (auth: string) =>
      router.handle({
        method: "GET",
        path: "/v1/notes",
        headers: { authorization: `Bearer ${auth}` },
      });
    const answer = await ask(token);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      owner: "acme",
      notes: [expect.objectContaining({ line: "@sam: owns the API" })],
    });
    expect((await ask(`${token}x`)).status).toBe(401);

    const withRepo = (repo: string) =>
      router.handle({
        method: "GET",
        path: "/v1/notes",
        headers: { authorization: `Bearer ${token}` },
        query: { repo },
      });
    const same = await withRepo("app");
    expect(same.status).toBe(200);
    expect((same.body as { notes: unknown[] }).notes).toHaveLength(1);
    expect((await withRepo("acme/app")).status).toBe(200);
    const otherOrg = await withRepo("otherorg/app");
    expect(otherOrg.status).toBe(403);
    expect(JSON.stringify(otherOrg.body)).not.toContain("owns the API");
    const other = await withRepo("elsewhere");
    expect(other.status).toBe(403);
    expect(JSON.stringify(other.body)).not.toContain("owns the API");

    const lease = leaseOf(claim);
    await coordinator.start(worker, claim.assignment!.assignmentId, lease);
    await coordinator.reportResult(worker, claim.assignment!.assignmentId, {
      ...lease,
      outcome: { kind: "no_changes", summary: "done" },
      provenance: {
        agent: "fake",
        workerId: worker.workerId,
        workerVersion: "0.1.0",
      },
    });
    expect((await ask(token)).status).toBe(401);
  });

  it("gives an agent's gh a read-only token for its run's own repositories only", async () => {
    const { coordinator, enrollWorker } = await setup();
    const asked: string[] = [];
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      checkout: {
        checkout: async () => undefined,
        readToken: async (owner, repositories) => {
          asked.push(`${owner}:${repositories.join(",")}`);
          return owner === "gone"
            ? undefined
            : { token: `ghs_${owner}`, expiresAt: "later" };
        },
      },
    });
    await coordinator.createTask({
      source: { kind: "operator", deliveryId: "d-gh" },
      title: "Move the pin",
      instructions: "",
      repository: "acme/app",
      workspace: [
        { repository: "acme/docs", baseRef: "HEAD", note: "" },
        { repository: "lib/core", baseRef: "HEAD", note: "" },
        { repository: "gone/old", baseRef: "HEAD", note: "" },
      ],
    });
    const worker = await enrollWorker("cloud");
    const claim = await coordinator.claim(worker, claimAll);
    const token = claim.notesToken!;
    const ask = (query?: Record<string, string>) =>
      router.handle({
        method: "GET",
        path: "/v1/github/token",
        headers: { authorization: `Bearer ${token}` },
        ...(query ? { query } : {}),
      });

    // The task's organization: a token for its run's repositories there.
    expect((await ask()).body).toEqual({
      owner: "acme",
      repositories: ["acme/app", "acme/docs"],
      token: "ghs_acme",
      expiresAt: "later",
    });
    expect((await ask({ repo: "acme/docs" })).body).toMatchObject({
      repositories: ["acme/app", "acme/docs"],
    });
    expect((await ask({ repo: "LIB/Core" })).body).toMatchObject({
      owner: "LIB",
      repositories: ["LIB/core"],
      token: "ghs_LIB",
    });
    expect((await ask({ owner: "lib" })).body).toMatchObject({
      repositories: ["lib/core"],
    });
    // Another repository of an organization the run reads, another
    // organization, and a repository that isn't owner/name: refused.
    const other = await ask({ repo: "acme/payroll" });
    expect(other.status).toBe(403);
    expect(JSON.stringify(other.body)).toContain("acme/payroll");
    expect((await ask({ owner: "other" })).status).toBe(403);
    expect((await ask({ repo: "other/app" })).status).toBe(403);
    expect((await ask({ repo: "../x" })).status).toBe(403);
    expect((await ask({ repo: "app" })).status).toBe(400);
    expect((await ask({ owner: "gone" })).status).toBe(404);
    // Only the run's own repositories are ever asked for.
    expect(asked).toEqual([
      "acme:app,docs",
      "acme:app,docs",
      "LIB:core",
      "lib:core",
      "gone:old",
    ]);
    expect(
      (
        await router.handle({
          method: "GET",
          path: "/v1/github/token",
          headers: { authorization: `Bearer ${token}x` },
        })
      ).status,
    ).toBe(401);
  });

  it("lets operators read, add and correct notes", async () => {
    const { coordinator, memory } = await setup();
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      memory,
    });
    const call = (method: string, path: string, body?: unknown) =>
      router.handle({
        method,
        path,
        headers: { authorization: "Bearer admin" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const added = await call("POST", "/v1/admin/orgs/acme/notes", {
      kind: "area",
      subject: "infra",
      repository: "app",
      text: "@ops owns it",
    });
    expect(added.status).toBe(200);
    expect(
      (await call("POST", "/v1/admin/orgs/acme/notes", { kind: "digest" }))
        .status,
    ).toBe(400);
    const listed = (await call("GET", "/v1/admin/orgs/acme/notes")).body as {
      notes: Array<{ id: string }>;
    };
    expect(listed.notes).toHaveLength(1);
    const digest = (
      await router.handle({
        method: "GET",
        path: "/v1/admin/orgs/acme/notes",
        query: { repo: "app", digest: "1" },
        headers: { authorization: "Bearer admin" },
      })
    ).body as { instructions: string };
    expect(digest.instructions).toContain("`infra`: @ops owns it");
    expect(
      (await call("DELETE", `/v1/admin/orgs/acme/notes/${listed.notes[0].id}`))
        .status,
    ).toBe(200);
    expect(await memory.list("acme")).toHaveLength(0);
  });
});
