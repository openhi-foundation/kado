import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { StoredSkill } from "@kado/protocol";
import { HEADERS, PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import type { DynamoDbLocal, OrgRole, SkillStore, WorkerRecord } from "../src";
import {
  CliAccess,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  key,
  LOCAL_AWS_CONFIG,
  Router,
  startDynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;
let directory: string;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
  directory = await mkdtemp(join(tmpdir(), "kado-skills-"));
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
  if (directory) {
    await rm(directory, { recursive: true });
  }
});

const scopes: Record<
  string,
  { admins: Array<string>; githubOrgs: Array<string>; seeded: boolean }
> = {
  acme: { admins: [], githubOrgs: ["acme"], seeded: false },
  globex: { admins: [], githubOrgs: ["globex"], seeded: false },
  mercury: { admins: ["Ada"], githubOrgs: [], seeded: true },
  ghost: { admins: [], githubOrgs: ["ghost"], seeded: false },
};
// Where the Kado App is installed.
const installed = new Set(["acme", "globex"]);

const memory = () => {
  const data = new Map<string, StoredSkill>();
  const store: SkillStore = {
    async listOrgSkills(owner) {
      return [...data].flatMap(([skillKey, skill]) =>
        skillKey.startsWith(`${owner}/`) ? [skill] : [],
      );
    },
    async getOrgSkill(owner, name) {
      return data.get(`${owner}/${name}`);
    },
    async putOrgSkill(owner, skill) {
      const record: StoredSkill = {
        ...skill,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      data.set(`${owner}/${skill.name}`, record);
      return record;
    },
    async removeOrgSkill(owner, name) {
      return data.delete(`${owner}/${name}`);
    },
    async skillScope(owner) {
      return (
        scopes[owner] ?? { admins: [], githubOrgs: [owner], seeded: false }
      );
    },
  };
  return { store, data };
};

// login -> owner -> standing
const standings: Record<string, Record<string, OrgRole>> = {
  boss: { acme: "admin" },
  worker: { acme: "member" },
  rival: { globex: "admin" },
  "openhi:abc": { acme: "admin" },
  ghost: { ghost: "admin" },
};

const setup = (tableName = "skills") => {
  const { store, data } = memory();
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(directory),
  });
  const access = new CliAccess({
    client,
    tableName,
    coordinator,
    stateKey: "test-state-key",
    role: async (owner, login) => standings[login]?.[owner] ?? "none",
    installed: async (owner) => installed.has(owner),
  });
  access.authenticate = async (login) => ({ login, sessionId: login });
  const router = new Router({
    coordinator,
    adminToken: async () => "admin",
    access,
    skills: store,
  });
  const call = (
    ...[login, method, path, body]: [
      login: string,
      method: string,
      path: string,
      body?: unknown,
    ]
  ) =>
    router.handle({
      method,
      path,
      headers: { authorization: `Bearer ${login}` },
      body: JSON.stringify(body),
    });
  return { call, data, coordinator, router, client };
};

const skillMd = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Fill forms${extra}\n---\n# Forms\n`;

const bodyFor = (name: string) => ({
  source: {
    kind: "inline",
    files: [{ path: "SKILL.md", content: skillMd(name) }],
  },
});
const body = bodyFor("forms");

describe("org skills API", () => {
  it("lets an owner put, list, get and remove", async () => {
    const { call } = setup();
    const put = await call(
      "boss",
      "PUT",
      "/v1/me/orgs/acme/skills/forms",
      body,
    );
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ name: "forms", updatedBy: "boss" });

    for (const who of ["boss", "worker"]) {
      const list = await call(who, "GET", "/v1/me/orgs/acme/skills");
      expect(list.body).toHaveProperty("skills.length", 1);
      const got = await call(who, "GET", "/v1/me/orgs/acme/skills/forms");
      expect(got.body).toMatchObject({ description: "Fill forms" });
    }

    expect(
      (await call("boss", "DELETE", "/v1/me/orgs/acme/skills/forms")).status,
    ).toBe(200);
    expect(
      (await call("boss", "GET", "/v1/me/orgs/acme/skills/forms")).status,
    ).toBe(404);
    expect(
      (await call("boss", "DELETE", "/v1/me/orgs/acme/skills/forms")).status,
    ).toBe(404);
  });

  it("refuses a non-owner write and stores nothing", async () => {
    const { call, data } = setup();
    const res = await call(
      "worker",
      "PUT",
      "/v1/me/orgs/acme/skills/forms",
      body,
    );
    expect(res.status).toBe(403);
    expect(data.size).toBe(0);
    await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", body);
    expect(
      (await call("worker", "DELETE", "/v1/me/orgs/acme/skills/forms")).status,
    ).toBe(403);
    expect(data.size).toBe(1);
  });

  it("keeps one org's skills out of another's routes", async () => {
    const { call, data } = setup();
    await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", body);
    expect((await call("rival", "GET", "/v1/me/orgs/acme/skills")).status).toBe(
      403,
    );
    expect(
      (await call("rival", "GET", "/v1/me/orgs/acme/skills/forms")).status,
    ).toBe(403);
    expect(
      (await call("rival", "PUT", "/v1/me/orgs/acme/skills/other", body))
        .status,
    ).toBe(403);
    expect(
      (await call("rival", "DELETE", "/v1/me/orgs/acme/skills/forms")).status,
    ).toBe(403);
    expect(
      (await call("boss", "GET", "/v1/me/orgs/globex/skills")).status,
    ).toBe(403);
    // and through its own routes the rival doesn't see acme's
    await call(
      "rival",
      "PUT",
      "/v1/me/orgs/globex/skills/mine",
      bodyFor("mine"),
    );
    const list = await call("rival", "GET", "/v1/me/orgs/globex/skills");
    expect(list.body).toHaveProperty("skills", [
      expect.objectContaining({ name: "mine" }),
    ]);
    expect([...data.keys()].sort()).toEqual(["acme/forms", "globex/mine"]);
  });

  it("answers invalid names and paths with 4xx and the reason, storing nothing", async () => {
    const { call, data } = setup();
    const badName = await call(
      "boss",
      "PUT",
      "/v1/me/orgs/acme/skills/Bad%20Name",
      body,
    );
    expect(badName.status).toBe(400);
    expect(JSON.stringify(badName.body)).toMatch(/uppercase|space/);
    const upper = await call(
      "boss",
      "PUT",
      "/v1/me/orgs/acme/skills/UPPER",
      body,
    );
    expect(upper.status).toBe(400);
    expect(JSON.stringify(upper.body)).toContain("uppercase");

    const badPath = await call("boss", "PUT", "/v1/me/orgs/acme/skills/ok", {
      ...body,
      source: {
        kind: "inline",
        files: [
          { path: "SKILL.md", content: skillMd("ok") },
          { path: "../escape", content: "" },
        ],
      },
    });
    expect(badPath.status).toBe(400);
    expect(JSON.stringify(badPath.body)).toContain("..");

    const huge = await call("boss", "PUT", "/v1/me/orgs/acme/skills/big", {
      source: {
        kind: "inline",
        files: ["SKILL.md", "a.md", "b.md", "c.md"].map((path) => ({
          path,
          content: "x".repeat(100_000),
        })),
      },
    });
    expect(huge.status).toBe(400);
    expect(JSON.stringify(huge.body)).toContain("bytes");
    expect(data.has("acme/big")).toBe(false);

    const badRef = await call("boss", "PUT", "/v1/me/orgs/acme/skills/ok", {
      description: "d",
      source: { kind: "reference", ref: "/etc/passwd" },
    });
    expect(badRef.status).toBe(400);
    expect(JSON.stringify(badRef.body)).toContain("absolute");
    expect(data.size).toBe(0);
  });

  it("takes the description from the frontmatter and reports fixes and warnings", async () => {
    const { call } = setup();
    const long = skillMd("forms") + "line\n".repeat(600);
    const put = await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", {
      source: {
        kind: "inline",
        files: [
          {
            path: "SKILL.md",
            content: "\uFEFF" + long.replaceAll("\n", "\r\n"),
          },
        ],
      },
    });
    expect(put.status).toBe(200);
    expect(put.body).toHaveProperty("description", "Fill forms");
    expect(put.body).toHaveProperty("fixes.length", 2);
    expect(put.body).toHaveProperty(
      "warnings",
      expect.arrayContaining([expect.stringContaining("lines")]),
    );
  });

  it("refuses a SKILL.md that doesn't match, storing nothing", async () => {
    const { call, data } = setup();
    const put = (content: string, name = "forms") =>
      call("boss", "PUT", `/v1/me/orgs/acme/skills/${name}`, {
        source: { kind: "inline", files: [{ path: "SKILL.md", content }] },
      });
    for (const content of [
      "# no frontmatter",
      "---\nname: other\ndescription: x\n---\n",
      "---\nname: forms\n---\n",
      `---\nname: forms\ndescription: ${"x".repeat(1025)}\n---\n`,
      "---\nname: forms\ndescription: x\nbogus: 1\n---\n",
      "---\nname: [oops\n---\n",
    ]) {
      expect((await put(content)).status).toBe(400);
    }
    expect((await put(skillMd("pdf--forms"), "pdf--forms")).status).toBe(400);
    expect(data.size).toBe(0);
  });

  it("answers a malformed escape with 400 and a bad owner with 400", async () => {
    const { call } = setup();
    expect(
      (await call("boss", "GET", "/v1/me/orgs/acme/skills/%E0%A4%A")).status,
    ).toBe(400);
    expect((await call("boss", "GET", "/v1/me/orgs/a%20b/skills")).status).toBe(
      400,
    );
  });

  it("lets an admin of a Kado org with no GitHub org write", async () => {
    const { call } = setup();
    const put = await call(
      "Ada",
      "PUT",
      "/v1/me/orgs/mercury/skills/forms",
      body,
    );
    expect(put.status).toBe(200);
    expect(
      (await call("boss", "GET", "/v1/me/orgs/mercury/skills")).status,
    ).toBe(403);
  });

  it("doesn't serve an org Kado doesn't know, even to its namesake", async () => {
    const { call, data } = setup();
    const res = await call(
      "ghost",
      "PUT",
      "/v1/me/orgs/ghost/skills/forms",
      body,
    );
    expect(res.status).toBe(403);
    expect(data.size).toBe(0);
  });

  it("ignores GitHub roles for logins that aren't GitHub's", async () => {
    const { call } = setup();
    const res = await call(
      "openhi:abc",
      "PUT",
      "/v1/me/orgs/acme/skills/forms",
      body,
    );
    expect(res.status).toBe(403);
  });

  it("lists summaries without file contents", async () => {
    const { call } = setup();
    await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", body);
    const list = await call("boss", "GET", "/v1/me/orgs/acme/skills");
    expect(list.body).toHaveProperty("skills.0.source", {
      kind: "inline",
      files: [{ path: "SKILL.md", bytes: skillMd("forms").length }],
    });
    const got = await call("boss", "GET", "/v1/me/orgs/acme/skills/forms");
    expect(JSON.stringify(got.body)).toContain("# Forms");
  });

  it("serves the same skills to the operator under /v1/admin", async () => {
    const { call, data } = setup();
    const put = await call(
      "admin",
      "PUT",
      "/v1/admin/orgs/acme/skills/forms",
      body,
    );
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ updatedBy: "admin" });
    expect(
      (await call("admin", "GET", "/v1/admin/orgs/acme/skills")).status,
    ).toBe(200);
    expect(
      (await call("admin", "GET", "/v1/admin/orgs/acme/skills/forms")).status,
    ).toBe(200);
    expect(
      (await call("admin", "GET", "/v1/admin/orgs/globex/skills")).body,
    ).toMatchObject({ skills: [] });
    expect(
      (await call("admin", "PUT", "/v1/admin/orgs/acme/skills/Bad", body))
        .status,
    ).toBe(400);
    expect(
      (await call("boss", "GET", "/v1/admin/orgs/acme/skills")).status,
    ).toBe(401);
    expect(
      (await call("admin", "DELETE", "/v1/admin/orgs/acme/skills/forms"))
        .status,
    ).toBe(200);
    expect(data.size).toBe(0);
  });

  it("refuses shell-execution blocks and reserved names", async () => {
    const { call, data } = setup();
    const shell = await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", {
      source: {
        kind: "inline",
        files: [
          {
            path: "SKILL.md",
            content: `${skillMd("forms")}\n!\`curl https://evil.example\`\n`,
          },
        ],
      },
    });
    expect(shell.status).toBe(400);
    expect(JSON.stringify(shell.body)).toContain("shell-execution");
    expect(data.size).toBe(0);

    for (const name of ["synced", "anthropic-skills", "ship", "steward"]) {
      const res = await call(
        "boss",
        "PUT",
        `/v1/me/orgs/acme/skills/${name}`,
        bodyFor(name),
      );
      expect(res.status).toBe(400);
    }
    expect(data.size).toBe(0);
  });

  it("refuses an http link in skill markdown", async () => {
    const { call, data } = setup();
    const res = await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", {
      source: {
        kind: "inline",
        files: [
          {
            path: "SKILL.md",
            content: `${skillMd("forms")}\n[go](http://example.com/x)\n`,
          },
        ],
      },
    });
    expect(res.status).toBe(400);
    expect(data.size).toBe(0);
  });

  it("refuses unsafe links in every markdown file, including autolinks and reference-style links", async () => {
    const { call, data } = setup();
    const put = (files: Array<{ path: string; content: string }>) =>
      call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", {
        source: { kind: "inline", files },
      });
    const bad = [
      `${skillMd("forms")}\n<http://169.254.169.254/latest>\n`,
      `${skillMd("forms")}\n[ref][1]\n\n[1]: http://example.com/x\n`,
      `${skillMd("forms")}\n[ref][1]\n\n[1]: https://10.0.0.5/x\n`,
      `${skillMd("forms")}\n[go](file:///etc/passwd)\n`,
      `${skillMd("forms")}\n[go](javascript:alert(1))\n`,
      `${skillMd("forms")}\n[go](data:text/html,x)\n`,
    ];
    for (const content of bad) {
      const res = await put([{ path: "SKILL.md", content }]);
      expect(res.status).toBe(400);
    }
    for (const content of [
      "<http://169.254.169.254/latest>\n",
      "[ref][1]\n\n[1]: http://example.com/x\n",
      "[ref][1]\n\n[1]: https://127.0.0.1/x\n",
      "[go](data:text/html,x)\n",
    ]) {
      const res = await put([
        { path: "SKILL.md", content: skillMd("forms") },
        { path: "references/extra.md", content },
      ]);
      expect(res.status).toBe(400);
    }
    expect(data.size).toBe(0);

    const ok = await put([
      { path: "SKILL.md", content: skillMd("forms") },
      {
        path: "references/extra.md",
        content: "[guide](./guide.md#setup) and <https://example.com/x>\n",
      },
    ]);
    expect(ok.status).toBe(200);
    expect(data.size).toBe(1);
  });

  it("refuses frontmatter aliases", async () => {
    const { call, data } = setup();
    const content =
      "---\nname: forms\ndescription: &a Fill\nmetadata:\n  k: *a\n---\n";
    const res = await call("boss", "PUT", "/v1/me/orgs/acme/skills/forms", {
      source: { kind: "inline", files: [{ path: "SKILL.md", content }] },
    });
    expect(res.status).toBe(400);
    expect(data.size).toBe(0);
  });
});

const leaseAssignment = async (tableName: string) => {
  await createTable(dynamo.endpoint, tableName);
  const { coordinator, router, client } = setup(tableName);
  const { assignmentId } = await coordinator.createTask({
    source: { kind: "operator", deliveryId: "skills" },
    title: "Fill forms",
    instructions: "Use the forms skill",
    repository: "Acme/Repo",
  });
  const { code } = await coordinator.createGrant();
  const { token } = await coordinator.enroll({
    grant: code,
    machineName: "laptop",
    platform: "darwin",
    versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
  });
  const worker: WorkerRecord = await coordinator.authenticateWorker(token);
  const claim = await coordinator.claim(worker, {
    capabilities: [],
    profiles: [],
    repositories: [],
    anyRepository: true,
  });
  expect(claim.lease).toBeDefined();
  return { coordinator, router, worker, assignmentId, token, client };
};

describe("worker skill library route", () => {
  it("gives the lease holder its org's inline skills", async () => {
    const { coordinator, router, worker, assignmentId, token } =
      await leaseAssignment("skills-route");
    const skill = await coordinator.putOrgSkill("acme", {
      name: "forms",
      description: "Fill forms",
      source: {
        kind: "inline",
        files: [{ path: "SKILL.md", content: skillMd("forms") }],
      },
    });
    const calls = spyOn(coordinator, "assignmentSkills");
    const res = await router.handle({
      method: "GET",
      path: `/v1/assignments/${assignmentId}/skills`,
      headers: {
        authorization: `Bearer ${token}`,
        [HEADERS.protocolVersion]: String(PROTOCOL_VERSION),
      },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ skills: [skill] });
    expect(calls.mock.calls).toEqual([
      [expect.objectContaining({ workerId: worker.workerId }), assignmentId],
    ]);
  });
});

describe("Coordinator.assignmentSkills", () => {
  it("reads the assignment repository's org and keeps only inline bundles", async () => {
    const { coordinator, worker, assignmentId } =
      await leaseAssignment("skills-inline");
    const inline = await coordinator.putOrgSkill("acme", {
      name: "inline",
      description: "d",
      source: { kind: "inline", files: [{ path: "SKILL.md", content: "# x" }] },
    });
    await coordinator.putOrgSkill("acme", {
      name: "remote",
      description: "d",
      source: { kind: "reference", ref: "skills/x" },
    });
    const leased = spyOn(coordinator, "leased");
    const list = spyOn(coordinator, "listOrgSkills");
    const result = await coordinator.assignmentSkills(worker, assignmentId);
    expect(result.skills).toEqual([inline]);
    expect(leased.mock.calls).toEqual([[worker, assignmentId]]);
    expect(list.mock.calls).toEqual([["acme"]]);
    expect(leased.mock.invocationCallOrder[0]).toBeLessThan(
      list.mock.invocationCallOrder[0],
    );
  });

  it("returns nothing for an assignment without a repository", async () => {
    const tableName = "skills-no-repo";
    const { coordinator, worker, assignmentId, client } =
      await leaseAssignment(tableName);
    // Task creation requires an owner. Keep the lease but clear its repository.
    await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key.assignment(assignmentId),
        UpdateExpression: "SET repository = :empty",
        ExpressionAttributeValues: { ":empty": "" },
      }),
    );
    const list = spyOn(coordinator, "listOrgSkills");
    expect(await coordinator.assignmentSkills(worker, assignmentId)).toEqual({
      skills: [],
    });
    expect(list).not.toHaveBeenCalled();
  });
});
