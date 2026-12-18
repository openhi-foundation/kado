import type { WorkflowRunRecord, WorkflowProvider } from "@kado/protocol";
import type { CreateTaskInput, Coordinator } from "../coordinator";
import {
  DynamoWorkflowRunStore,
  WorkflowCards,
  type CardRef,
  type CardSurface,
} from "../workflows";
import type { GitHubApp } from "./app";
import type { GitHubBoards } from "./boards";

const marked = (marker: string) => `<!-- kado:workflow ${marker} -->`;

/** Where a card's issue is, as kept in a run's `surface`. */
const issueOf = (card: CardRef) => {
  const s = card.surface ?? {};
  if (!s.installationId || !s.owner || !s.repo || !s.number) {
    throw new Error(`card ${card.card} has no issue to write to`);
  }
  return {
    installationId: Number(s.installationId),
    repo: `${s.owner}/${s.repo}`,
    name: String(s.repo),
    owner: String(s.owner),
    number: Number(s.number),
  };
};

/**
 * What a workflow does on a GitHub card: comments on its issue, one per
 * marker, and moves on its project board. A comment is looked for by its
 * marker before it's posted, so a retry after a crash adds nothing.
 */
export class GitHubCardSurface implements CardSurface {
  public constructor(
    private readonly app: GitHubApp,
    private readonly boards: GitHubBoards,
  ) {}

  public async comment(card: CardRef, marker: string, body: string) {
    const issue = issueOf(card);
    const tag = marked(marker);
    const path = `/repos/${issue.repo}/issues/${issue.number}/comments`;
    for (let page = 1; page <= 20; page++) {
      const comments = await this.app.request<Array<{ body?: string }>>(
        issue.installationId,
        "GET",
        `${path}?per_page=100&page=${page}`,
        undefined,
        issue.name,
      );
      if (comments.some((c) => c.body?.includes(tag))) return;
      if (comments.length < 100) break;
    }
    await this.app.request(
      issue.installationId,
      "POST",
      path,
      { body: `${tag}\n${body}` },
      issue.name,
    );
  }

  public async moveTo(card: CardRef, column: string) {
    if (!card.board) return;
    await this.boards.moveToColumn(
      card.card,
      card.board,
      column,
      issueOf(card).owner,
    );
  }

  public async openPullRequest(record: WorkflowRunRecord, marker: string) {
    const issue = issueOf(record);
    const change = record.change;
    if (!change?.branch) return;
    const head = `${issue.owner}:${change.branch}`;
    const pulls = `/repos/${issue.repo}/pulls`;
    const open = await this.app.request<Array<unknown>>(
      issue.installationId,
      "GET",
      `${pulls}?head=${encodeURIComponent(head)}&state=all`,
      undefined,
      issue.name,
    );
    if (open.length > 0) return;
    const repository = await this.app.request<{ default_branch: string }>(
      issue.installationId,
      "GET",
      `/repos/${issue.repo}`,
      undefined,
      issue.name,
    );
    await this.app.request(
      issue.installationId,
      "POST",
      pulls,
      {
        title: `${record.workflow.name}: #${issue.number}`,
        head: change.branch,
        base: repository.default_branch,
        body: `${marked(marker)}\nFrom workflow ${record.workflow.engine.kind === "provider" ? record.workflow.engine.provider : "kado"}/${record.workflow.name}@${record.version}, run ${record.externalRunId}. Closes #${issue.number}.`,
      },
      issue.name,
    );
  }
}

/** Providers Kado can run workflows through, by the name boards bind. */
export const workflowProviders: Record<string, WorkflowProvider> = {};

/** The workflow cards for a GitHub App, over the coordinator's table. */
export const githubWorkflowCards = (
  app: GitHubApp,
  coordinator: Coordinator,
  boards: GitHubBoards,
  store: DynamoWorkflowRunStore,
  providers: Readonly<Record<string, WorkflowProvider>> = workflowProviders,
  log?: (line: Record<string, unknown>) => void,
) =>
  new WorkflowCards(
    providers,
    store,
    new GitHubCardSurface(app, boards),
    coordinator,
    async (card) => {
      const owner = card.surface?.owner;
      if (!owner) return undefined;
      // A read error propagates so ingress retries; only a missing registry is undefined.
      return (await coordinator.getOrgWorkflows(String(owner)))?.config;
    },
    undefined,
    log,
    async (card) => {
      const s = card.surface;
      if (!s?.owner || !s.repo) return {};
      const settings = (
        await coordinator
          .getRepository(`${s.owner}/${s.repo}`)
          .catch(() => undefined)
      )?.settings;
      return settings?.baseUpdates
        ? { baseUpdates: settings.baseUpdates }
        : { baseUpdates: "failure" };
    },
  );

/** The card behind a task made from an issue, if it came from one. */
export const cardOfTask = (task: CreateTaskInput): CardRef | undefined => {
  const c = task.source.context ?? {};
  if ((task.kind ?? "code") !== "code" || !c.issueNodeId) return undefined;
  const labels = String(c.issueLabels ?? "")
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  return {
    card: String(c.issueNodeId),
    labels,
    surface: {
      installationId: Number(c.installationId),
      owner: String(c.owner),
      repo: String(c.repo),
      number: Number(c.issueNumber),
    },
  };
};
