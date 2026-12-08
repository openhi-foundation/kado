import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliveryPolicy, resolveWorkflow } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  GitHubPullRequests,
  LOCAL_AWS_CONFIG,
  QaStarter,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type GitHubApp,
} from "../src";

const V2_NO_LEAD_NO_QA = JSON.stringify({
  workflows: [
    {
      name: "software-delivery",
      current: "2",
      holders: { reviewer: ["alice"] },
      versions: [
        {
          version: "2",
          workflow: {
            type: "blueprint",
            key: "software-delivery",
            swimlanes: [
              { name: "PM" },
              { name: "Engineer" },
              { name: "Reviewer" },
              { name: "Delivery System" },
            ],
            outputs: { ".code": ":change" },
            variables: {
              ".engine": ":kado",
              ".lead-handles-stops": false,
            },
            model: [
              {
                id: "1",
                type: "wait",
                title: "Ready",
                lane: "pm",
                edges: [{ target: "2" }],
              },
              {
                id: "2",
                type: "task",
                title: "Implement",
                lane: "engineer",
                edges: [{ target: "3" }],
              },
              {
                id: "3",
                type: "decision",
                title: "Approve?",
                lane: "reviewer",
                edges: [
                  { target: "4", label: "yes" },
                  { target: "2", label: "no" },
                ],
              },
              {
                id: "4",
                type: "wait",
                title: "Merged",
                lane: "delivery-system",
                edges: [{ target: "5" }],
              },
              { id: "5", type: "milestone", title: "Done", lane: "pm" },
            ],
          },
        },
      ],
    },
  ],
});

describe("editable default software-delivery GFL workflow (#208)", () => {
  let db: DynamoDbLocal;
  let coordinator: Coordinator;
  let router: Router;

  beforeAll(async () => {
    db = await startDynamoDbLocal();
    const tableName = `kado-delivery-wf-${Date.now()}`;
    await createTable(db.endpoint, tableName);
    const client = createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: db.endpoint,
    });
    const dir = await mkdtemp(join(tmpdir(), "kado-delivery-wf-"));
    coordinator = new Coordinator({
      client,
      tableName,
      artifacts: new FileArtifactStore(dir),
    });
    router = new Router({
      coordinator,
      adminToken: async () => "admin-secret",
    });
  }, 120_000);

  afterAll(async () => {
    await db?.stop();
  });

  it("exposes the built-in default workflow and pins edited versions onto new tasks without changing in-flight tasks", async () => {
    const before = await router.handle({
      method: "GET",
      path: "/v1/admin/orgs/acme/workflows",
      headers: { authorization: "Bearer admin-secret" },
    });
    expect(before.status).toBe(200);
    const body = before.body as {
      builtIn: boolean;
      defaultConfig: { workflows: Array<{ name: string }> };
    };
    expect(body.builtIn).toBe(true);
    expect(body.defaultConfig.workflows[0].name).toBe("software-delivery");

    // Task A starts under the built-in v1 default.
    const r1 = resolveWorkflow({});
    if ("refused" in r1) throw new Error(r1.refused);
    const taskA = await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "wf-a",
        context: {
          owner: "acme",
          repo: "app",
          issueNumber: 1,
          issueNodeId: "I_A",
        },
      },
      title: "Card A",
      instructions: "do A",
      repository: "acme/app",
      workflow: {
        name: r1.workflow.name,
        version: r1.workflow.version,
        policy: deliveryPolicy(r1.workflow),
      },
    });

    // Org uploads edited v2 (Lead review removed, QA removed, reviewer holder = alice).
    const put = await router.handle({
      method: "PUT",
      path: "/v1/admin/orgs/acme/workflows",
      headers: {
        authorization: "Bearer admin-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: V2_NO_LEAD_NO_QA }),
    });
    expect(put.status).toBe(200);

    // Task B starts under v2.
    const org = (await coordinator.getOrgWorkflows("acme"))?.config;
    const r2 = resolveWorkflow({ org });
    if ("refused" in r2) throw new Error(r2.refused);
    const taskB = await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "wf-b",
        context: {
          owner: "acme",
          repo: "app",
          issueNumber: 2,
          issueNodeId: "I_B",
        },
      },
      title: "Card B",
      instructions: "do B",
      repository: "acme/app",
      workflow: {
        name: r2.workflow.name,
        version: r2.workflow.version,
        policy: deliveryPolicy(r2.workflow),
      },
    });

    // In-flight Task A still has v1; Task B has v2.
    const storedA = await coordinator.getTask(taskA.taskId);
    const storedB = await coordinator.getTask(taskB.taskId);
    expect(storedA?.workflow?.version).toBe("1");
    expect(storedA?.workflow?.policy.leadReview).toBe(true);
    expect(storedA?.workflow?.policy.leadMaxRounds).toBe(3);

    expect(storedB?.workflow?.version).toBe("2");
    expect(storedB?.workflow?.policy.leadReview).toBe(false);
    expect(storedB?.workflow?.policy.leadHandlesStops).toBe(false);
    expect(storedB?.workflow?.policy.qaOnTesting).toBe(false);
    expect(storedB?.workflow?.policy.signOffHolders).toEqual(["alice"]);
  });

  it("skips Lead review and QA on tasks whose pinned GFL workflow removes them", async () => {
    const org = (await coordinator.getOrgWorkflows("acme"))?.config;
    const r2 = resolveWorkflow({ org });
    if ("refused" in r2) throw new Error(r2.refused);
    const created = await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "wf-skip",
        context: {
          owner: "acme",
          repo: "app",
          issueNumber: 10,
          issueNodeId: "I_SKIP",
          installationId: 1,
          checks: JSON.stringify({ draft: ["ci"], ready: ["ci"] }),
        },
      },
      title: "Card Skip",
      instructions: "do skip",
      repository: "acme/app",
      workflow: {
        name: r2.workflow.name,
        version: r2.workflow.version,
        policy: deliveryPolicy(r2.workflow),
      },
    });

    // 1. QA skipped when card enters Testing under v2 (no QA step).
    const fakeApp = {
      accountLogin: "kado",
      botLogin: "kado[bot]",
      serves: () => true,
      installationFor: async () => 1,
      request: async () => ({}),
      graphql: async (_inst: number, query: string) => {
        if (query.includes("markPullRequestReadyForReview")) return {};
        return {
          repository: {
            pullRequest: {
              id: "PR_10",
              isDraft: true,
              state: "OPEN",
              headRefOid: "a".repeat(40),
              baseRefName: "main",
              baseRefOid: "b".repeat(40),
              baseRef: { target: { oid: "b".repeat(40) } },
              mergeable: "MERGEABLE",
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: "a".repeat(40),
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "ci",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      },
    } as unknown as GitHubApp;
    const qa = new QaStarter(fakeApp, coordinator);
    const qaStarted = await qa.enteredTesting([
      { contentId: "I_SKIP", board: "acme/1", entry: "entry-skip" },
    ]);
    expect(qaStarted).toBe(0);

    // 2. Lead review skipped on PR reconcile when v2 has no Lead review step.
    let leadReadCalled = false;
    const requestedReviewers: Array<string> = [];
    const prApp = {
      accountLogin: "kado",
      botLogin: "kado[bot]",
      serves: () => true,
      request: async (
        _inst: number,
        method: string,
        path: string,
        body?: Record<string, unknown>,
      ) => {
        if (method === "GET" && path.endsWith("/pulls/10")) {
          return {
            node_id: "PR_10",
            state: "open",
            draft: true,
            mergeable: true,
            mergeable_state: "clean",
            head: { sha: "a".repeat(40), ref: "kado/10" },
            base: { ref: "main", sha: "b".repeat(40) },
            user: { login: "kado[bot]" },
            requested_reviewers: [],
            requested_teams: [],
          };
        }
        if (method === "GET" && path.includes("/check-runs")) {
          return {
            check_runs: [
              { name: "ci", status: "completed", conclusion: "success" },
            ],
          };
        }
        if (method === "GET" && path.includes("/status")) {
          return { statuses: [] };
        }
        if (method === "GET" && path.includes("/reviews")) return [];
        if (
          method === "GET" &&
          path.includes("/collaborators/alice/permission")
        ) {
          return { permission: "admin" };
        }
        if (method === "POST" && path.endsWith("/requested_reviewers")) {
          requestedReviewers.push(
            ...((body?.reviewers as Array<string>) ?? []),
          );
          return {};
        }
        return {};
      },
      graphql: async (_inst: number, query: string) => {
        if (query.includes("markPullRequestReadyForReview")) return {};
        return {
          repository: {
            pullRequest: {
              id: "PR_10",
              isDraft: true,
              state: "OPEN",
              headRefOid: "a".repeat(40),
              baseRefName: "main",
              baseRefOid: "b".repeat(40),
              baseRef: { target: { oid: "b".repeat(40) } },
              mergeable: "MERGEABLE",
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: "a".repeat(40),
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "ci",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      },
    } as unknown as GitHubApp;

    const prRecord = {
      repository: "acme/app",
      number: 10,
      taskId: created.taskId,
      assignmentId: created.assignmentId,
      branch: "kado/10",
      baseRef: "main",
      headSha: "a".repeat(40),
      installationId: 1,
      createdAt: new Date().toISOString(),
    };
    await coordinator.requestCancel(created.assignmentId);
    await coordinator.putPullRequest(prRecord);
    const pulls = new GitHubPullRequests(prApp, coordinator).withLead({
      readPull: async () => {
        leadReadCalled = true;
        return { state: "ready", note: "ok" };
      },
      note: async () => {},
    } as never);
    const phase = await pulls.reconcile(prRecord);
    expect(phase).toBe("validated");
    expect(leadReadCalled).toBe(false);
    expect(requestedReviewers).toEqual(["alice"]);
  });
});
