import type { AddNoteRequest, OrgNote } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  CoordinatorError,
  createDocumentClient,
  createTable,
  curatedOrder,
  describe as describeNote,
  citesOrg,
  isStatement,
  leadReview,
  LOCAL_AWS_CONFIG,
  linkSupersedes,
  notesOf,
  recordNotes,
  standing,
  statementResources,
  stillHere,
  MEMORY_BYTES,
  MemoryProviders,
  MemoryUnavailable,
  MemoryUnsupported,
  OrgMemory,
  RoutedOrgMemory,
  startDynamoDbLocal,
  withCapabilities,
  type Compaction,
  type DynamoDbLocal,
  type LearnedFact,
  type MemberCheck,
  type MemoryView,
  type OrgMemoryProvider,
  type Proposal,
  type Published,
} from "../src";

/** A second provider, in process, to keep the contract honest. */
class InMemoryOrgMemory implements OrgMemoryProvider {
  private readonly notes = new Map<string, OrgNote>();
  private n = 0;

  private k(owner: string, id: string) {
    return `${owner.toLowerCase()}/${id}`;
  }
  private put(note: OrgNote) {
    this.notes.set(this.k(note.owner, note.id), note);
  }
  private now() {
    return new Date(1_700_000_000_000 + this.n++ * 1000).toISOString();
  }

  async list(owner: string) {
    return [...this.notes.values()].filter(
      (x) => x.owner === owner.toLowerCase(),
    );
  }
  async get(owner: string, id: string) {
    return this.notes.get(this.k(owner, id));
  }
  async statements(owner: string, repository?: string) {
    return (await this.list(owner))
      .filter(
        (n) =>
          isStatement(n.kind) &&
          (!repository || !n.repository || n.repository === repository),
      )
      .map(statementResources);
  }
  async add(owner: string, input: AddNoteRequest) {
    const at = this.now();
    const note: OrgNote = {
      id: `mem_${this.n}`,
      owner: owner.toLowerCase(),
      kind: input.kind,
      subject: input.subject,
      ...(input.repository ? { repository: input.repository } : {}),
      text: input.text,
      source: "operator",
      status: "active",
      ...(input.by ? { by: input.by } : {}),
      ...(input.said ? { said: input.said } : {}),
      ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      count: 1,
      createdAt: at,
      lastSeenAt: at,
    };
    const linked = linkSupersedes(await this.list(owner), note);
    this.put(linked);
    return linked;
  }
  async publish(
    owner: string,
    repository: string | undefined,
    note: Published,
    ref: string,
  ) {
    const id = `kdo_${ref}`;
    if (this.notes.has(this.k(owner, id))) return false;
    const at = this.now();
    this.put(
      linkSupersedes(await this.list(owner), {
        id,
        owner: owner.toLowerCase(),
        ...note,
        ...(repository ? { repository } : {}),
        source: "kado",
        status: "active",
        count: 1,
        link: ref,
        createdAt: at,
        lastSeenAt: at,
      }),
    );
    return true;
  }
  async propose(
    owner: string,
    repository: string | undefined,
    proposal: Proposal,
    ref: string,
  ) {
    const id = `agt_${ref}`;
    if (this.notes.has(this.k(owner, id))) return false;
    const at = this.now();
    this.put({
      id,
      owner: owner.toLowerCase(),
      ...proposal,
      ...(repository ? { repository } : {}),
      source: "agent",
      status: "proposed",
      count: 1,
      link: ref,
      createdAt: at,
      lastSeenAt: at,
    });
    return true;
  }
  async addTesting(
    owner: string,
    learned: { subject: string; text: string; repository?: string },
    ref: string,
  ) {
    const id = `tst_${ref}`;
    if (this.notes.has(this.k(owner, id))) return false;
    const at = this.now();
    this.put({
      id,
      owner: owner.toLowerCase(),
      kind: "testing",
      ...learned,
      source: "agent",
      status: "active",
      count: 1,
      link: ref,
      createdAt: at,
      lastSeenAt: at,
    });
    return true;
  }
  async accept(owner: string, id: string) {
    const note = await this.get(owner, id);
    if (note?.status !== "proposed") {
      throw new CoordinatorError("not_found", `no proposal ${id}`);
    }
    const next = linkSupersedes(await this.list(owner), {
      ...note,
      status: "active",
    });
    this.put(next);
    return next;
  }
  async reject(owner: string, id: string) {
    const note = await this.get(owner, id);
    if (note?.status !== "proposed") {
      throw new CoordinatorError("not_found", `no proposal ${id}`);
    }
    this.notes.delete(this.k(owner, id));
  }
  async remove(owner: string, id: string) {
    if (!this.notes.delete(this.k(owner, id))) {
      throw new CoordinatorError("not_found", `no note ${id}`);
    }
  }
  private learnedKey(f: LearnedFact) {
    return `lrn_${f.kind}:${f.repository}:${f.role ?? ""}:${f.subject}`.toLowerCase();
  }
  async learn(owner: string, f: LearnedFact & { ref: string; link?: string }) {
    const id = this.learnedKey(f);
    const at = this.now();
    const current = await this.get(owner, id);
    if (current?.lastRef === f.ref) return false;
    this.put({
      id,
      owner: owner.toLowerCase(),
      kind: f.kind,
      subject: f.subject,
      repository: f.repository,
      text: "",
      source: "learned",
      status: "active",
      count: (current?.count ?? 0) + 1,
      lastRef: f.ref,
      createdAt: current?.createdAt ?? at,
      lastSeenAt: at,
    });
    return true;
  }
  async unlearn(owner: string, f: LearnedFact) {
    this.notes.delete(this.k(owner, this.learnedKey(f)));
  }
  async forget(owner: string, login: string) {
    let n = 0;
    for (const note of await this.list(owner)) {
      if (
        note.subject.toLowerCase() === login.toLowerCase() ||
        note.by === login ||
        note.text.toLowerCase().includes(`@${login.toLowerCase()}`)
      ) {
        this.notes.delete(this.k(owner, note.id));
        n++;
      }
    }
    return n;
  }
  async view(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<MemoryView> {
    const kept: Array<OrgNote> = [];
    const inRepo = (await this.list(owner)).filter(
      (x) =>
        !x.repository ||
        x.repository.toLowerCase() === repository.toLowerCase(),
    );
    for (const x of standing(inRepo)) {
      if (isMember && !(await stillHere(x, (l) => isMember(owner, l)))) {
        continue;
      }
      kept.push(x);
    }
    const digest = kept.find((x) => x.kind === "digest");
    return {
      curated: curatedOrder(
        kept.filter((x) => x.source !== "learned" && x.kind !== "digest"),
      ),
      recent: kept.filter((x) => x.source === "learned" && x.kind !== "digest"),
      older: [],
      ...(digest ? { digest } : {}),
    };
  }
  async render(owner: string, repository: string, isMember?: MemberCheck) {
    const view = await this.view(owner, repository, isMember);
    const lines: Array<string> = [];
    let bytes = 0;
    for (const x of [...view.curated, ...view.recent]) {
      const line = `- ${describeNote(x)}`;
      if (bytes + Buffer.byteLength(line) > MEMORY_BYTES) break;
      lines.push(line);
      bytes += Buffer.byteLength(line) + 1;
    }
    return ["## About this organization", "", ...lines].join("\n");
  }
  async lookup(
    owner: string,
    filter: { repository?: string; subject?: string },
    isMember?: MemberCheck,
  ) {
    const view = await this.view(owner, filter.repository ?? "", isMember);
    return [...view.curated, ...view.recent]
      .filter((x) => !filter.subject || x.subject === filter.subject)
      .map((x) => ({ id: x.id, line: describeNote(x) }));
  }
  async compactions(): Promise<Array<Compaction>> {
    return [];
  }
  async putDigest(
    owner: string,
    repository: string,
    text: string,
    coveredUntil: string,
  ) {
    const id = `dig_${repository}`;
    const current = await this.get(owner, id);
    const at = this.now();
    const note: OrgNote = {
      id,
      owner: owner.toLowerCase(),
      kind: "digest",
      subject: repository,
      repository,
      text,
      source: "learned",
      status: "active",
      count: (current?.count ?? 0) + 1,
      ...(current ? { previous: current.text } : {}),
      coveredUntil,
      createdAt: current?.createdAt ?? at,
      lastSeenAt: at,
    };
    this.put(note);
    return note;
  }
  async revertDigest(owner: string, repository: string) {
    const id = `dig_${repository}`;
    const current = await this.get(owner, id);
    if (!current) throw new CoordinatorError("not_found", `no digest`);
    if (!current.previous) {
      await this.remove(owner, id);
      return undefined;
    }
    const { previous, ...rest } = current;
    const note = { ...rest, text: previous, coveredUntil: "" };
    this.put(note);
    return note;
  }
}

let dynamo: DynamoDbLocal | undefined;
let tableCount = 0;

beforeAll(async () => {
  try {
    dynamo = await startDynamoDbLocal();
  } catch {
    dynamo = undefined; // No Docker here; the DynamoDB contract run is skipped.
  }
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const dynamoProvider = async (): Promise<OrgMemoryProvider> => {
  const tableName = `kado-provider-${++tableCount}`;
  await createTable(dynamo!.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo!.endpoint,
  });
  return new OrgMemory(client, tableName);
};

const contract = (
  name: string,
  make: () => Promise<OrgMemoryProvider>,
  enabled: () => boolean,
) => {
  const test = (title: string, fn: (m: OrgMemoryProvider) => Promise<void>) =>
    it(`${name}: ${title}`, async () => {
      if (!enabled()) return;
      await fn(await make());
    });

  test("operator notes are listed, read back and removed", async (m) => {
    const note = await m.add("acme", {
      kind: "area",
      subject: "packages/cli",
      text: "owned by sam",
    });
    expect((await m.get("acme", note.id))?.text).toBe("owned by sam");
    expect((await m.list("acme")).map((n) => n.id)).toContain(note.id);
    await m.remove("acme", note.id);
    expect(await m.get("acme", note.id)).toBeUndefined();
    await expect(m.remove("acme", note.id)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("proposals are once per ref, hidden until accepted", async (m) => {
    const proposal = {
      kind: "area",
      subject: "docs",
      text: "lee owns it",
    } as const;
    expect(await m.propose("acme", "app", proposal, "run1:1")).toBe(true);
    expect(await m.propose("acme", "app", proposal, "run1:1")).toBe(false);
    const [note] = await m.list("acme");
    expect(note!.status).toBe("proposed");
    expect((await m.view("acme", "app")).curated).toEqual([]);
    await m.accept("acme", note!.id);
    expect((await m.view("acme", "app")).curated.map((n) => n.id)).toEqual([
      note!.id,
    ]);
    await m.propose("acme", "app", { ...proposal, subject: "x" }, "run1:2");
    const second = (await m.list("acme")).find((n) => n.subject === "x")!;
    await m.reject("acme", second.id);
    expect(await m.get("acme", second.id)).toBeUndefined();
    await expect(m.accept("acme", "nope")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("a learned fact counts once per ref", async (m) => {
    const fact = { kind: "person", repository: "app", subject: "sam" } as const;
    expect(await m.learn("acme", { ...fact, ref: "pr1" })).toBe(true);
    expect(await m.learn("acme", { ...fact, ref: "pr1" })).toBe(false);
    expect(await m.learn("acme", { ...fact, ref: "pr2" })).toBe(true);
    const [note] = await m.list("acme");
    expect(note!.count).toBe(2);
    await m.unlearn("acme", fact);
    expect(await m.list("acme")).toEqual([]);
  });

  test("forget drops what is about one person", async (m) => {
    await m.add("acme", { kind: "person", subject: "sam", text: "reviews" });
    await m.add("acme", { kind: "area", subject: "x", text: "ask @sam" });
    await m.add("acme", { kind: "area", subject: "y", text: "ask lee" });
    expect(await m.forget("acme", "sam")).toBe(2);
    expect((await m.list("acme")).map((n) => n.subject)).toEqual(["y"]);
  });

  test("digests roll back one step, then to none", async (m) => {
    await m.putDigest("acme", "app", "first", "2026-01-01");
    await m.putDigest("acme", "app", "second", "2026-02-01");
    expect((await m.revertDigest("acme", "app"))?.text).toBe("first");
    expect(await m.revertDigest("acme", "app")).toBeUndefined();
    await expect(m.revertDigest("acme", "app")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("notes stay inside their organization and repository", async (m) => {
    await m.add("acme", {
      kind: "area",
      subject: "a",
      text: "acme only",
      repository: "app",
    });
    await m.add("acme", {
      kind: "area",
      subject: "b",
      text: "other repo",
      repository: "site",
    });
    await m.add("globex", { kind: "area", subject: "c", text: "globex only" });
    expect((await m.list("globex")).map((n) => n.text)).toEqual([
      "globex only",
    ]);
    const rendered = await m.render("acme", "app");
    expect(rendered).toContain("acme only");
    expect(rendered).not.toContain("other repo");
    expect(rendered).not.toContain("globex only");
    const acme = (await m.list("acme"))[0]!;
    expect(await m.get("globex", acme.id)).toBeUndefined();
    await expect(m.remove("globex", acme.id)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("the rendered notes stay within the size bound", async (m) => {
    for (let i = 0; i < 40; i++) {
      await m.add("acme", {
        kind: "area",
        subject: `area-${i}`,
        text: "x".repeat(200),
      });
    }
    const body = (await m.render("acme", "app"))
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .join("\n");
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MEMORY_BYTES + 40);
  });

  const said = "https://github.com/acme/app/issues/7#issuecomment-1";

  test("each new kind is stored, read by every run and found by lookup", async (m) => {
    for (const kind of ["goal", "constraint", "decision", "owner"] as const) {
      await m.add("acme", {
        kind,
        subject: `${kind}-subject`,
        text: `a ${kind} text`,
        by: "sam",
        said,
      });
    }
    const rendered = await m.render("acme", "app");
    expect(rendered).toContain("Goal `goal-subject`");
    expect(rendered).toContain("Constraint `constraint-subject`");
    expect(rendered).toContain("Decision `decision-subject`");
    expect(rendered).toContain("Owner of `owner-subject`");
    expect(rendered).toContain(said);
    const found = await m.lookup("acme", { subject: "owner-subject" });
    expect(found.map((f) => f.line).join()).toContain("owner text");
  });

  test("a newer decision supersedes the older and links to it", async (m) => {
    const first = await m.add("acme", {
      kind: "decision",
      subject: "cadence",
      text: "ship on Fridays",
      by: "sam",
      said,
    });
    const second = await m.add("acme", {
      kind: "decision",
      subject: "cadence",
      text: "ship on Thursdays",
      by: "sam",
      said,
    });
    expect(second.supersedes).toBe(first.id);
    expect((await m.get("acme", first.id))?.text).toBe("ship on Fridays");
    const rendered = await m.render("acme", "app");
    expect(rendered).toContain("ship on Thursdays");
    expect(rendered).not.toContain("ship on Fridays");
    expect(rendered).toContain(`replaces ${first.id}`);
  });

  test("the Lead publishes its own note with its run, once per ref", async (m) => {
    const note: Published = {
      kind: "constraint",
      subject: "data",
      text: "no PHI in logs",
      by: "lee",
      said,
      run: "asg1/att1",
    };
    expect(await m.publish("acme", "app", note, "asg1/att1#0")).toBe(true);
    expect(await m.publish("acme", "app", note, "asg1/att1#0")).toBe(false);
    const [stored] = await m.list("acme");
    expect(stored).toMatchObject({
      source: "kado",
      status: "active",
      run: "asg1/att1",
      said,
    });
    expect(await m.render("acme", "app")).toContain("no PHI in logs");
  });

  test("a person's note outranks Kado's, and Kado never replaces it", async (m) => {
    const person = await m.add("acme", {
      kind: "decision",
      subject: "db",
      text: "use Postgres",
      by: "sam",
      said,
    });
    await m.publish(
      "acme",
      "app",
      {
        kind: "decision",
        subject: "db",
        text: "use MySQL",
        by: "lee",
        said,
        run: "r",
        supersedes: person.id,
      },
      "r#0",
    );
    const kadoNote = (await m.list("acme")).find((n) => n.source === "kado")!;
    expect(kadoNote.supersedes).toBeUndefined();
    expect((await m.get("acme", person.id))?.text).toBe("use Postgres");
    const rendered = await m.render("acme", "app");
    expect(rendered).toContain("use Postgres");
    expect(rendered).not.toContain("use MySQL");
  });

  test("forgetting a member drops the statements they said", async (m) => {
    await m.add("acme", {
      kind: "goal",
      subject: "g",
      text: "grow",
      by: "gone",
      said,
    });
    await m.add("acme", { kind: "goal", subject: "h", text: "stay" });
    const rendered = await m.render(
      "acme",
      "app",
      async (_o, l) => l !== "gone",
    );
    expect(rendered).not.toContain("grow");
    expect(rendered).toContain("stay");
    expect(await m.forget("acme", "gone")).toBe(1);
    expect((await m.list("acme")).map((n) => n.subject)).toEqual(["h"]);
  });

  test("statements come back as OHIR resources", async (m) => {
    const goal = await m.add("acme", {
      kind: "goal",
      subject: "reliability",
      text: "Ship with no failed deploys",
      by: "sam",
      said: "https://github.com/acme/app/issues/1#issuecomment-2",
    });
    await m.add("acme", { kind: "area", subject: "docs", text: "lee owns it" });
    const found = await m.statements("acme");
    expect(found.map((r) => r.statement.id)).toEqual([goal.id]);
    expect(found[0].statement.resourceType).toBe("Goal");
    expect(found[0].provenance.target[0].reference).toBe(`Goal/${goal.id}`);
    expect(await m.get("acme", goal.id)).toMatchObject({
      kind: "goal",
      by: "sam",
      source: "operator",
    });
    expect(await m.statements("other")).toEqual([]);
  });

  test("people who left are left out", async (m) => {
    await m.add("acme", { kind: "person", subject: "gone", text: "was here" });
    await m.add("acme", { kind: "person", subject: "here", text: "is here" });
    const rendered = await m.render(
      "acme",
      "app",
      async (_o, l) => l === "here",
    );
    expect(rendered).toContain("is here");
    expect(rendered).not.toContain("was here");
  });
};

contract(
  "memory",
  async () => new InMemoryOrgMemory(),
  () => true,
);
contract("dynamodb", dynamoProvider, () => dynamo !== undefined);

const ALL = { retrieve: true, write: true, delete: true };

describe("memory provider capabilities", () => {
  it("a read-only provider reads and reports writes and deletes as unsupported", async () => {
    const inner = new InMemoryOrgMemory();
    const note = await inner.add("acme", {
      kind: "area",
      subject: "a",
      text: "t",
    });
    const readOnly = withCapabilities("wiki", inner, {
      retrieve: true,
      write: false,
      delete: false,
    });
    expect((await readOnly.list("acme")).length).toBe(1);
    await expect(
      readOnly.add("acme", { kind: "area", subject: "b", text: "t" }),
    ).rejects.toBeInstanceOf(MemoryUnsupported);
    await expect(readOnly.remove("acme", note.id)).rejects.toMatchObject({
      code: "unsupported",
      status: 501,
    });
    await expect(readOnly.forget("acme", "sam")).rejects.toBeInstanceOf(
      MemoryUnsupported,
    );
    expect((await inner.list("acme")).length).toBe(1);
  });
});

describe("memory provider selection", () => {
  const registry = (choice: Record<string, string>) =>
    new MemoryProviders(
      [
        {
          name: "dynamodb",
          capabilities: ALL,
          provider: new InMemoryOrgMemory(),
        },
        { name: "other", capabilities: ALL, provider: new InMemoryOrgMemory() },
      ],
      async (owner) => choice[owner],
    );

  it("defaults to dynamodb and keeps each org's provider apart", async () => {
    const memory = new RoutedOrgMemory(registry({ globex: "other" }));
    await memory.add("acme", { kind: "area", subject: "a", text: "acme" });
    await memory.add("globex", { kind: "area", subject: "b", text: "globex" });
    expect((await memory.list("acme")).map((n) => n.text)).toEqual(["acme"]);
    expect((await memory.list("globex")).map((n) => n.text)).toEqual([
      "globex",
    ]);
  });

  it("fails visibly when the org's provider isn't configured, with no fallback", async () => {
    const memory = new RoutedOrgMemory(registry({ acme: "wiki" }));
    const error = await memory.list("acme").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MemoryUnavailable);
    expect(error).toHaveProperty("status", 503);
    await expect(
      memory.add("acme", { kind: "area", subject: "a", text: "t" }),
    ).rejects.toBeInstanceOf(MemoryUnavailable);
  });

  it("reports a provider's failure as unavailable and keeps coordinator errors", async () => {
    const broken = new InMemoryOrgMemory();
    broken.list = async () => {
      throw new Error("connection refused");
    };
    const memory = new RoutedOrgMemory(
      new MemoryProviders([
        { name: "dynamodb", capabilities: ALL, provider: broken },
      ]),
    );
    await expect(memory.list("acme")).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("connection refused"),
    });
    await expect(memory.remove("acme", "nope")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("compacts only each provider's own orgs", async () => {
    const a = new InMemoryOrgMemory();
    const b = new InMemoryOrgMemory();
    const compaction = (owner: string): Compaction => ({
      owner,
      repository: "app",
      older: [],
    });
    a.compactions = async () => [compaction("acme"), compaction("globex")];
    b.compactions = async () => [compaction("globex"), compaction("acme")];
    const memory = new RoutedOrgMemory(
      new MemoryProviders(
        [
          { name: "dynamodb", capabilities: ALL, provider: a },
          { name: "other", capabilities: ALL, provider: b },
        ],
        async (owner) => (owner === "globex" ? "other" : undefined),
      ),
    );
    expect(await memory.compactions()).toEqual([
      compaction("acme"),
      compaction("globex"),
    ]);
  });
});

describe("Lead and PM writers", () => {
  const owner = "acme";
  const said = "https://github.com/acme/app/issues/7#issuecomment-1";
  const line = (kind: string, tags: string) =>
    `Done.\nNote: ${kind} cadence - ship on Thursdays${tags}\n`;

  it("parses by, said and supersedes from a Note line and keeps them out of the summary", () => {
    const { notes, summary } = notesOf(
      line("decision", ` | by @sam | said ${said} | supersedes not_1`),
    );
    expect(notes).toEqual([
      {
        kind: "decision",
        subject: "cadence",
        text: "ship on Thursdays",
        by: "sam",
        said,
        supersedes: "not_1",
      },
    ]);
    expect(summary.trim()).toBe("Done.");
  });

  it("the Lead reviews: rejects a statement without who or where, leaves the rest to an operator", () => {
    expect(leadReview({ kind: "decision", by: "sam", said })).toBe("leave");
    expect(leadReview({ kind: "decision", by: "sam" })).toBe("reject");
    expect(leadReview({ kind: "decision", by: "sam", said: "nope" })).toBe(
      "reject",
    );
    expect(leadReview({ kind: "area" })).toBe("leave");
  });

  it("a writer's statement is published only when it cites the organization's GitHub", () => {
    expect(citesOrg(owner, { by: "sam", said })).toBe(true);
    expect(
      citesOrg(owner, {
        by: "sam",
        said: `https://github.com/orgs/${owner}/projects/1`,
      }),
    ).toBe(true);
    expect(
      citesOrg(owner, { by: "sam", said: "https://github.com/other/app/1" }),
    ).toBe(false);
    expect(
      citesOrg(owner, {
        by: "sam",
        said: "https://acme.slack.com/archives/C1",
      }),
    ).toBe(false);
    expect(citesOrg(owner, { by: "sam" })).toBe(false);
  });

  it("a worker proposes and an operator decides; a PM publishes; plain notes wait", async () => {
    const memory = new InMemoryOrgMemory();
    const { notes } = notesOf(
      [
        line("decision", ` | by @sam | said ${said}`),
        "Note: goal nolink - no link given",
        "Note: area docs - lee owns it",
      ].join("\n"),
    );
    await recordNotes(memory, owner, "app", notes, "asg/att", "sr-engineer");
    const byKind = Object.fromEntries(
      (await memory.list(owner)).map((n) => [n.kind, n]),
    );
    expect(byKind.decision).toMatchObject({
      source: "agent",
      status: "proposed",
      run: "asg/att",
    });
    expect(byKind.goal).toBeUndefined();
    expect(byKind.area).toMatchObject({ status: "proposed" });
    // Nothing reaches a later run until an operator accepts it.
    expect(await memory.render(owner, "app")).not.toContain(
      "ship on Thursdays",
    );
    await memory.accept(owner, byKind.decision.id);
    expect(await memory.render(owner, "app")).toContain("ship on Thursdays");
    // A redelivery changes nothing.
    await recordNotes(memory, owner, "app", notes, "asg/att", "sr-engineer");
    expect((await memory.list(owner)).length).toBe(2);

    const sam = async () => ({
      author: "Sam",
      body: "We agreed: Ship on THURSDAYS.",
    });
    await recordNotes(
      memory,
      owner,
      "app",
      notes.slice(0, 1),
      "asg/pm",
      "pm",
      sam,
    );
    const published = (await memory.list(owner)).find(
      (n) => n.source === "kado",
    );
    expect(published).toMatchObject({ run: "asg/pm", said });
  });

  it("a PM statement is proposed when the link's author can't be confirmed", async () => {
    const { notes } = notesOf(line("decision", ` | by @sam | said ${said}`));
    for (const authorOf of [
      undefined,
      async () => ({ author: "mallory", body: "ship on Thursdays" }),
      async () => ({ author: "sam", body: "something unrelated" }),
      async () => ({ author: "sam" }),
      async () => undefined,
      async () => {
        throw new Error("404");
      },
    ]) {
      const memory = new InMemoryOrgMemory();
      await recordNotes(memory, owner, "app", notes, "asg/pm", "pm", authorOf);
      const [note] = await memory.list(owner);
      expect(note).toMatchObject({ source: "agent", status: "proposed" });
    }
  });

  it("a PM statement with too little text to vouch for is proposed", async () => {
    const { notes } = notesOf(
      `Done.\nNote: decision cadence - ok! | by @sam | said ${said}\n`,
    );
    const memory = new InMemoryOrgMemory();
    await recordNotes(
      memory,
      owner,
      "app",
      notes,
      "asg/pm",
      "pm",
      async () => ({ author: "sam", body: "ok, sounds good!" }),
    );
    const [note] = await memory.list(owner);
    expect(note).toMatchObject({ source: "agent", status: "proposed" });
  });

  it("a statement by Kado itself is refused", async () => {
    const { notes } = notesOf(
      line("decision", ` | by @kado[bot] | said ${said}`),
    );
    const memory = new InMemoryOrgMemory();
    await recordNotes(
      memory,
      owner,
      "app",
      notes,
      "asg/pm",
      "pm",
      async () => ({ author: "kado[bot]", body: "ship on Thursdays" }),
      (login) => login.startsWith("kado"),
    );
    expect(await memory.list(owner)).toEqual([]);
  });

  it("a redelivery rejects a malformed proposal a crash left behind", async () => {
    const memory = new InMemoryOrgMemory();
    const bad = notesOf("Note: goal nolink - no link given").notes;
    await memory.propose(owner, "app", bad[0], "asg/att#0");
    await recordNotes(memory, owner, "app", bad, "asg/att", "sr-engineer");
    expect(await memory.list(owner)).toEqual([]);
  });

  it("supersession is for decisions on the same repository, and teams stay", async () => {
    const memory = new InMemoryOrgMemory();
    const wide = await memory.add(owner, {
      kind: "decision",
      subject: "cadence",
      text: "weekly",
    });
    const area = await memory.add(owner, {
      kind: "area",
      subject: "docs",
      text: "lee",
    });
    const repoDecision = await memory.add(owner, {
      kind: "decision",
      subject: "cadence",
      repository: "app",
      text: "daily",
      supersedes: wide.id,
    });
    expect(repoDecision.supersedes).toBeUndefined();
    const goal = await memory.add(owner, {
      kind: "goal",
      subject: "g",
      text: "x",
      supersedes: area.id,
    });
    expect(goal.supersedes).toBeUndefined();
    const team = await memory.add(owner, {
      kind: "owner",
      subject: "ci",
      text: "@acme/platform owns it",
    });
    expect(await stillHere(team, async (l) => l !== "acme")).toBe(true);
  });

  it("a conversation's statements are for the whole organization", async () => {
    const memory = new InMemoryOrgMemory();
    const { notes } = notesOf(line("decision", ` | by @sam | said ${said}`));
    await recordNotes(
      memory,
      owner,
      "_conversation",
      notes,
      "asg/pm",
      "pm",
      async () => ({ author: "sam", body: "ship on Thursdays" }),
    );
    const [note] = await memory.list(owner);
    expect(note.repository).toBeUndefined();
    expect(await memory.render(owner, "app")).toContain("ship on Thursdays");
  });
});
