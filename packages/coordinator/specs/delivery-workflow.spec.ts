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
                swimlane: "pm",
                edges: [{ target: "2" }],
              },
              {
                id: "2",
                type: "task",
                title: "Implement",
                swimlane: "engineer",
                edges: [{ target: "3" }],
              },
              {
                id: "3",
                type: "decision",
                title: "Approve?",
                swimlane: "reviewer",
                edges: [
                  { target: "4", label: "yes" },
                  { target: "2", label: "no" },
                ],
              },
              {
                id: "4",
                type: "wait",
                title: "Merged",
                swimlane: "delivery-system",
                edges: [{ target: "5" }],
              },
              { id: "5", type: "milestone", title: "Done", swimlane: "pm" },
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
        },
        checks: { draft: ["ci"], ready: ["ci"] },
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
    // GitHub's draft state per PR: the ready mutation changes it, and the
    // re-read after the mutation must see that change.
    const draftByPr = new Map<string, boolean>();
    const isDraft = (id: string) => draftByPr.get(id) ?? true;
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
            draft: isDraft("PR_10"),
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
        if (query.includes("markPullRequestReadyForReview")) {
          draftByPr.set("PR_10", false);
          return {};
        }
        return {
          repository: {
            pullRequest: {
              id: "PR_10",
              isDraft: isDraft("PR_10"),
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

    // 3. With Lead review off, only an up-to-date draft PR leaves draft. The
    // Lead is wired in, so it's the task's pinned policy that skips it.
    expect(
      (await coordinator.getTask(created.taskId))?.workflow?.policy.leadReview,
    ).toBe(false);
    const reconcileDraft = async (
      number: number,
      state: { mergeable: "MERGEABLE" | "CONFLICTING"; behind?: boolean },
    ) => {
      const readied: Array<string> = [];
      let leadRead = false;
      const id = `PR_${number}`;
      const app = {
        ...prApp,
        request: async (
          inst: number,
          method: string,
          path: string,
          body?: Record<string, unknown>,
        ) => {
          if (method === "GET" && path.endsWith(`/pulls/${number}`)) {
            return {
              node_id: id,
              state: "open",
              draft: isDraft(id),
              mergeable: state.mergeable === "MERGEABLE",
              mergeable_state: state.behind
                ? "behind"
                : state.mergeable === "MERGEABLE"
                  ? "clean"
                  : "dirty",
              head: { sha: "a".repeat(40), ref: `kado/${number}` },
              base: { ref: "main", sha: "b".repeat(40) },
              user: { login: "kado[bot]" },
              requested_reviewers: [],
              requested_teams: [],
            };
          }
          if (method === "GET" && path.includes("/branches/")) {
            return { commit: { sha: "c".repeat(40) } };
          }
          if (method === "GET" && path.includes("/compare/")) {
            return { behind_by: state.behind ? 2 : 0 };
          }
          return prApp.request(inst, method, path, body);
        },
        graphql: async (inst: number, query: string, vars?: never) => {
          if (query.includes("markPullRequestReadyForReview")) {
            readied.push(id);
            draftByPr.set(id, false);
            return {};
          }
          const res = (await prApp.graphql(inst, query, vars)) as {
            repository: { pullRequest: Record<string, unknown> };
          };
          res.repository.pullRequest = {
            ...res.repository.pullRequest,
            id,
            isDraft: isDraft(id),
            mergeable: state.mergeable,
          };
          return res;
        },
      } as unknown as GitHubApp;
      const record = {
        ...prRecord,
        number,
        branch: `kado/${number}`,
      };
      await coordinator.putPullRequest(record);
      await new GitHubPullRequests(app, coordinator)
        .withLead({
          readPull: async () => {
            leadRead = true;
            return { state: "ready", note: "ok" };
          },
          note: async () => {},
        } as never)
        .reconcile(record);
      // Nothing is running on the PR, so it's never held as busy.
      const stored = await coordinator.getPullRequest("acme/app", number);
      expect(stored?.followUp?.assignmentId).toBeUndefined();
      expect(stored?.fix).toBeUndefined();
      expect(leadRead).toBe(false);
      return readied;
    };
    // Control: the same PR, mergeable, is marked ready.
    expect(await reconcileDraft(11, { mergeable: "MERGEABLE" })).toEqual([
      "PR_11",
    ]);
    // Conflicting: stays draft.
    expect(await reconcileDraft(12, { mergeable: "CONFLICTING" })).toEqual([]);
    // Behind its base: the pinned workflow has no update-base step, so
    // Kado doesn't merge the base in and the repository's own setting is
    // not read. (Merging for "behind" is covered in pulls.spec.ts.)
    expect(
      (await coordinator.getTask(created.taskId))?.workflow?.policy.baseUpdates,
    ).toBe("never");
    await coordinator.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      baseUpdates: "behind",
    } as never);
    expect(
      await reconcileDraft(13, { mergeable: "MERGEABLE", behind: true }),
    ).toEqual(["PR_13"]);
  });
});
