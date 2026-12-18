import type { BoardRecord, Coordinator } from "../coordinator";
import { Refused } from "./assistant";
import { mentionsIssue, sameProblem, type Described } from "./duplicates";
import { GitHubError, type GitHubApp } from "../github/app";
import type { GitHubBoards, Query } from "../github/boards";
import { issueImages } from "../github/images";
import {
  atLeast,
  type Permission,
  type RepositoryAccess,
} from "../github/oauth";
import { textValue } from "../text";

const LIST_BOARDS = `query($login: String!) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { number title url closed }
      }
    }
  }
}`;

const PROJECT = `query($login: String!, $number: Int!) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        id title url
        fields(first: 50) {
          nodes {
            __typename
            ... on ProjectV2FieldCommon { id name dataType }
            ... on ProjectV2SingleSelectField { options { id name } }
            ... on ProjectV2IterationField {
              configuration {
                iterations { id title startDate duration }
                completedIterations { id title startDate duration }
              }
            }
          }
        }
      }
    }
  }
}`;

const ITEMS = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on ProjectV2 {
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isArchived updatedAt
          fieldValues(first: 20) {
            nodes {
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue {
                name field { ... on ProjectV2FieldCommon { name } }
              }
              ... on ProjectV2ItemFieldIterationValue {
                title iterationId field { ... on ProjectV2FieldCommon { name } }
              }
            }
          }
          content {
            __typename
            ... on Issue {
              id number title url state updatedAt
              repository { nameWithOwner }
              labels(first: 10) { nodes { name } }
              issueType { name }
              assignees(first: 5) { nodes { login } }
              closedByPullRequestsReferences(first: 5, includeClosedPrs: true) {
                nodes { number merged mergedAt repository { nameWithOwner } }
              }
            }
            ... on PullRequest {
              id number title url state updatedAt
              repository { nameWithOwner }
              assignees(first: 5) { nodes { login } }
              author { login }
            }
          }
        }
      }
    }
  }
}`;

const ADD_ITEM = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) {
    item { id }
  }
}`;

const SET_FIELD = `mutation($project: ID!, $item: ID!, $field: ID!, $value: ProjectV2FieldValue!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field, value: $value }
  ) { projectV2Item { id } }
}`;

const CLEAR_FIELD = `mutation($project: ID!, $item: ID!, $field: ID!) {
  clearProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field }
  ) { projectV2Item { id } }
}`;

const ARCHIVE = `mutation($project: ID!, $item: ID!) {
  archiveProjectV2Item(input: { projectId: $project, itemId: $item }) {
    item { id }
  }
}`;

export interface Iteration {
  readonly id: string;
  readonly title: string;
  readonly startDate: string;
  readonly duration: number;
}

export interface Project {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly selects: Array<{
    id: string;
    name: string;
    options: Array<{ id: string; name: string }>;
  }>;
  readonly iterations: Array<{
    id: string;
    name: string;
    iterations: Array<Iteration>;
    completed: Array<Iteration>;
  }>;
  readonly others: Array<{ name: string; type: string }>;
}

export interface BoardItem {
  readonly itemId: string;
  /** The issue or PR's node id, for Kado's own records about it. */
  readonly contentId?: string;
  readonly issue?: string;
  readonly title: string;
  readonly url?: string;
  readonly kind: string;
  readonly state?: string;
  readonly repository?: string;
  readonly columns: Record<string, string>;
  readonly sprint?: { field: string; title: string; id: string };
  readonly labels: Array<string>;
  readonly type?: string;
  readonly assignees: Array<string>;
  /** A PR's author. */
  readonly author?: string;
  /** PRs that close this issue and have merged, while it's still open. */
  readonly mergedPulls?: Array<{ pull: string; mergedAt: string }>;
  readonly updatedAt: string;
  readonly archived: boolean;
}

const ownerOf = (board: string) => board.slice(0, board.lastIndexOf("/"));

/** An open issue's merged closing PRs, which mean it's likely done. */
export const mergedPullsOf = (
  content: Record<string, unknown>,
): Pick<BoardItem, "mergedPulls"> => {
  if (content.state !== "OPEN") return {};
  const merged = (
    (
      content.closedByPullRequestsReferences as
        | {
            nodes?: Array<{
              number: number;
              merged: boolean;
              mergedAt?: string;
              repository: { nameWithOwner: string };
            }>;
          }
        | undefined
    )?.nodes ?? []
  )
    .filter((p) => p.merged)
    .map((p) => ({
      pull: `${p.repository.nameWithOwner}#${p.number}`,
      mergedAt: String(p.mergedAt ?? ""),
    }));
  return merged.length ? { mergedPulls: merged } : {};
};

/** "owner/repo#12" in parts, or a refusal the agent can read. */
export const parseRef = (ref: string) => {
  const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(ref.trim());
  if (!match) {
    throw new Refused(`${ref} isn't an issue or PR like owner/repo#12`);
  }
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
};
const numberOf = (board: string) =>
  Number(board.slice(board.lastIndexOf("/") + 1));

const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);

/** The iteration running on a day, and the one after it. */
export const sprintsOn = (
  iterations: ReadonlyArray<Iteration>,
  today: string,
) => {
  const sorted = [...iterations].sort((a, b) =>
    a.startDate.localeCompare(b.startDate),
  );
  const current = sorted.find(
    (i) => i.startDate <= today && today < addDays(i.startDate, i.duration),
  );
  const next = sorted.find((i) => i.startDate > today);
  return { current, next };
};

/**
 * What the assistant can see and do on GitHub for one conversation: only
 * the workspace's organizations, only repositories the person can read.
 */
const BODY_LIMIT = 20_000;

/** An issue's or PR's description, marked when it was cut. */
const capBody = (body: string) =>
  body.length > BODY_LIMIT
    ? `${body.slice(0, BODY_LIMIT)}\n[description cut at ${BODY_LIMIT} characters]`
    : body;

const COMMENT_LIMIT = 4_000;
const TOTAL_LIMIT = 60_000;
const SHORT_LIMIT = 400;

const cutNote = (limit: number) => `\n[comment cut at ${limit} characters]`;

/**
 * Keeps the newest events whole by shortening the oldest ones until the
 * texts together fit the total limit.
 */
const fitTotal = <T extends { text: string }>(events: T[]): T[] => {
  let total = events.reduce((sum, e) => sum + e.text.length, 0);
  for (const floor of [SHORT_LIMIT, 0]) {
    for (const e of events) {
      if (total <= TOTAL_LIMIT) return events;
      const note = (keep: number) =>
        `\n[comment shortened to ${keep} characters]`;
      const keep = Math.max(
        floor,
        e.text.length - (total - TOTAL_LIMIT) - note(e.text.length).length,
      );
      if (keep + note(keep).length >= e.text.length) continue;
      const next = `${e.text.slice(0, keep)}${note(keep)}`;
      total -= e.text.length - next.length;
      e.text = next;
    }
  }
  return events;
};

export class AssistantGitHub {
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly boards: GitHubBoards,
    private readonly access: RepositoryAccess,
    private readonly today: () => string = () =>
      new Date().toISOString().slice(0, 10),
  ) {}

  /** Refuse anything outside the workspace's organizations. */
  public visibleOwner(owners: ReadonlyArray<string>, owner: string) {
    if (!owners.includes(owner.toLowerCase())) {
      throw new Refused(
        `${owner} isn't in this Kado workspace's organizations, so work here can't see it. That's Kado's workspace boundary, not GitHub access: the Kado app may be installed on ${owner} for another workspace.`,
      );
    }
  }

  public async role(
    repository: string,
    login: string | undefined,
  ): Promise<Permission> {
    if (!login) return "none";
    const [owner, repo] = repository.split("/");
    return this.access.permission(owner, repo, login);
  }

  public async canRead(repository: string, login: string | undefined) {
    return atLeast(await this.role(repository, login), "read");
  }

  public async requireRole(
    repository: string,
    login: string | undefined,
    need: Permission,
  ) {
    if (!atLeast(await this.role(repository, login), need)) {
      throw new Refused(
        `${login ?? "this person"} needs ${need} access to ${repository} for that`,
      );
    }
  }

  /** Board settings are for an owner of the board's organization. */
  public async requireOrgOwner(org: string, login: string | undefined) {
    if (!login || !(await this.isOrgOwner(org, login))) {
      throw new Refused(`only an owner of ${org} can change that`);
    }
  }

  /** An active member of an organization, or the person whose account it is. */
  public async isOrgMember(org: string, login: string): Promise<boolean> {
    if (org.toLowerCase() === login.toLowerCase()) return true;
    try {
      const m = await this.app.request<{ state?: string }>(
        await this.app.installationFor(org),
        "GET",
        `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
      );
      return m.state === "active";
    } catch {
      return false;
    }
  }

  public async requireOrgMember(org: string, login: string | undefined) {
    if (!login || !(await this.isOrgMember(org, login))) {
      throw new Refused(`only a member of ${org} can do that`);
    }
  }

  /**
   * An owner of an organization, or the person whose personal account it
   * is: either can change Kado's settings for it.
   */
  public async isOrgOwner(org: string, login: string): Promise<boolean> {
    if (org.toLowerCase() === login.toLowerCase()) return true;
    try {
      const m = await this.app.request<{ role?: string; state?: string }>(
        await this.app.installationFor(org),
        "GET",
        `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
      );
      return m.role === "admin" && m.state === "active";
    } catch {
      return false;
    }
  }

  /**
   * GitHub apps can't reach project boards on a personal account, so Kado
   * can't follow one there: boards come with an organization.
   */
  public async requireOrgBoards(owner: string) {
    let type: string | undefined;
    try {
      type = await this.app.accountType(owner);
    } catch {
      // Unsure: let GitHub say no when Kado tries.
    }
    if (type === "User") {
      throw new Refused(
        `${owner} is a personal account, and GitHub apps can't reach project boards on personal accounts, so Kado can't follow its boards. Boards come with an organization: when the repositories move to one, Kado carries its settings over.`,
      );
    }
  }

  /** The App must be installed on an account before Kado can work there. */
  public async requireInstalled(owner: string) {
    try {
      await this.app.installationFor(owner);
    } catch {
      throw new Refused(
        `Kado isn't installed on ${owner} yet; an owner of ${owner} installs it first`,
      );
    }
  }

  /** Serve an account's events from now on, once it's linked. */
  public serveLinked(owner: string) {
    this.app.serveLinked([owner]);
  }

  /**
   * Where a repository is now, as GitHub says: it follows renames and
   * moves to another account. Asked as `via`'s installation, which can see
   * it once it has moved there. Undefined when it can't be found.
   */
  public async currentName(
    repository: string,
    via: string,
  ): Promise<string | undefined> {
    try {
      const repo = await this.app.request<{ full_name: string }>(
        await this.app.installationFor(via),
        "GET",
        `/repos/${repository}`,
      );
      return repo.full_name;
    } catch {
      return undefined;
    }
  }

  /** A line on boards for an account Kado just moved to. */
  public async boardsNote(owner: string): Promise<string> {
    try {
      await this.requireOrgBoards(owner);
      return ` ${owner}'s project boards can be followed now: ask me to follow one.`;
    } catch {
      return "";
    }
  }

  public async listBoards(org: string) {
    await this.requireOrgBoards(org);
    const data = await this.app.graphql<{
      repositoryOwner: {
        projectsV2?: {
          nodes: Array<{
            number: number;
            title: string;
            url: string;
            closed: boolean;
          }>;
        };
      } | null;
    }>(await this.app.installationFor(org), LIST_BOARDS, { login: org });
    const configured = new Set(
      (await this.coordinator.listBoards()).map((b) => b.board.toLowerCase()),
    );
    return (data.repositoryOwner?.projectsV2?.nodes ?? [])
      .filter((p) => !p.closed)
      .map((p) => ({
        board: `${org}/${p.number}`,
        title: p.title,
        url: p.url,
        followed: configured.has(`${org}/${p.number}`.toLowerCase()),
      }));
  }

  /**
   * The board someone means: "owner/number" as given, or a board in the
   * workspace's organizations whose name matches, ignoring case and words
   * like "board". Refuses with the choices when none or several match.
   */
  public async resolveBoard(
    input: string,
    owners: ReadonlyArray<string>,
  ): Promise<string> {
    const given = input.trim();
    if (/^[\w.-]+\/[1-9]\d*$/.test(given)) {
      this.visibleOwner(owners, ownerOf(given));
      return given;
    }
    const boards = (
      await Promise.all(owners.map((o) => this.listBoards(o).catch(() => [])))
    ).flat();
    const plain = (text: string) =>
      text
        .toLowerCase()
        .replace(/\b(the|board|project|kanban)\b/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    const wanted = plain(given);
    let found = boards.filter(
      (b) => b.title.toLowerCase() === given.toLowerCase(),
    );
    if (found.length === 0) {
      found = boards.filter((b) => plain(b.title) === wanted);
    }
    if (found.length === 0 && wanted) {
      found = boards.filter((b) => plain(b.title).includes(wanted));
    }
    if (found.length === 1) return found[0].board;
    const list = (bs: typeof boards) =>
      bs.map((b) => `"${b.title}"`).join(", ") || "none";
    if (found.length > 1) {
      throw new Refused(
        `"${given}" could be ${list(found)}; ask which one they mean`,
      );
    }
    throw new Refused(
      `there's no board called "${given}" in ${owners.join(", ")}; the boards are ${list(boards)}`,
    );
  }

  public async project(board: string): Promise<Project> {
    const owner = ownerOf(board);
    const data = await this.app.graphql<{
      repositoryOwner: {
        projectV2: {
          id: string;
          title: string;
          url: string;
          fields: {
            nodes: Array<{
              __typename: string;
              id?: string;
              name?: string;
              dataType?: string;
              options?: Array<{ id: string; name: string }>;
              configuration?: {
                iterations: Array<Iteration>;
                completedIterations: Array<Iteration>;
              };
            }>;
          };
        } | null;
      } | null;
    }>(await this.app.installationFor(owner), PROJECT, {
      login: owner,
      number: numberOf(board),
    });
    const p = data.repositoryOwner?.projectV2;
    if (!p) throw new Refused(`there's no board ${board}`);
    const fields = p.fields.nodes.filter((f) => f.id && f.name);
    return {
      id: p.id,
      title: p.title,
      url: p.url,
      selects: fields
        .filter((f) => f.options)
        .map((f) => ({ id: f.id!, name: f.name!, options: f.options! })),
      iterations: fields
        .filter((f) => f.configuration)
        .map((f) => ({
          id: f.id!,
          name: f.name!,
          iterations: f.configuration!.iterations,
          completed: f.configuration!.completedIterations,
        })),
      others: fields
        .filter((f) => !f.options && !f.configuration)
        .map((f) => ({ name: f.name!, type: String(f.dataType ?? "") })),
    };
  }

  /**
   * A board's cards that `login` can see; `null` is Kado itself, for a
   * check-in, which sees every card on a board it follows.
   */
  public async items(
    board: string,
    login: string | undefined | null,
  ): Promise<Array<BoardItem>> {
    const project = await this.project(board);
    const installationId = await this.app.installationFor(ownerOf(board));
    const iterationFields = new Set(project.iterations.map((i) => i.name));
    const out: Array<BoardItem> = [];
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const data = await this.app.graphql<{
        node: {
          items: {
            pageInfo: { hasNextPage: boolean; endCursor: string };
            nodes: Array<Record<string, unknown>>;
          };
        } | null;
      }>(installationId, ITEMS, { id: project.id, after });
      const items = data.node?.items;
      if (!items) break;
      for (const node of items.nodes) {
        out.push(this.itemOf(node, iterationFields));
      }
      if (!items.pageInfo.hasNextPage) break;
      after = items.pageInfo.endCursor;
    }
    if (login === null) {
      return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    const visible: Array<BoardItem> = [];
    const seen = new Map<string, boolean>();
    for (const item of out) {
      if (!item.repository) {
        visible.push(item);
        continue;
      }
      if (!seen.has(item.repository)) {
        seen.set(item.repository, await this.canRead(item.repository, login));
      }
      if (seen.get(item.repository)) visible.push(item);
    }
    return visible.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private itemOf(
    node: Record<string, unknown>,
    iterationFields: Set<string>,
  ): BoardItem {
    const content = (node.content ?? {}) as Record<string, unknown>;
    const values =
      (node.fieldValues as { nodes?: Array<Record<string, unknown>> })?.nodes ??
      [];
    const columns: Record<string, string> = {};
    let sprint: BoardItem["sprint"];
    for (const v of values) {
      const field = String(
        (v.field as { name?: string } | undefined)?.name ?? "",
      );
      if (v.__typename === "ProjectV2ItemFieldSingleSelectValue" && v.name) {
        columns[field] = textValue.parse(v.name);
      } else if (
        v.__typename === "ProjectV2ItemFieldIterationValue" &&
        iterationFields.has(field)
      ) {
        sprint = { field, title: String(v.title), id: String(v.iterationId) };
      }
    }
    const repository = (
      content.repository as { nameWithOwner?: string } | undefined
    )?.nameWithOwner;
    return {
      itemId: String(node.id),
      ...(content.id ? { contentId: textValue.parse(content.id) } : {}),
      ...(repository && content.number
        ? { issue: `${repository}#${textValue.parse(content.number)}` }
        : {}),
      title: textValue.parse(content.title ?? "(draft)"),
      ...(content.url ? { url: textValue.parse(content.url) } : {}),
      kind: textValue.parse(content.__typename ?? "DraftIssue"),
      ...(content.state ? { state: textValue.parse(content.state) } : {}),
      ...(repository ? { repository } : {}),
      columns,
      ...(sprint ? { sprint } : {}),
      labels: (
        (content.labels as { nodes?: Array<{ name: string }> })?.nodes ?? []
      ).map((l) => l.name),
      ...((content.issueType as { name?: string } | null)?.name
        ? { type: (content.issueType as { name: string }).name }
        : {}),
      assignees: (
        (content.assignees as { nodes?: Array<{ login: string }> })?.nodes ?? []
      ).map((a) => a.login),
      ...((content.author as { login?: string } | null)?.login
        ? { author: (content.author as { login: string }).login }
        : {}),
      ...mergedPullsOf(content),
      updatedAt: textValue.parse(content.updatedAt ?? node.updatedAt ?? ""),
      archived: Boolean(node.isArchived),
    };
  }

  /** GitHub issue search, in the workspace's organizations only. */
  public async searchIssues(
    query: string,
    owners: ReadonlyArray<string>,
    login: string | undefined,
    /** Only these repositories, for a code run. */
    scope?: ReadonlyArray<string>,
  ) {
    const only = scope?.map((r) => r.toLowerCase());
    const found: Array<{
      issue: string;
      title: string;
      url: string;
      state: string;
      updatedAt: string;
    }> = [];
    // The person's own qualifiers can't reach past the workspace.
    const clean = query.replace(/\b(org|user|repo):\S+/gi, "").trim();
    for (const owner of owners) {
      // A code run searches its own repositories, not the whole org.
      const repos = only?.filter((r) =>
        r.startsWith(`${owner.toLowerCase()}/`),
      );
      if (repos && !repos.length) continue;
      const within = repos
        ? repos.map((r) => `repo:${r}`).join(" ")
        : `org:${owner}`;
      let installationId: number;
      try {
        installationId = await this.app.installationFor(owner);
      } catch {
        continue;
      }
      const result = await this.app.request<{
        items: Array<{
          number: number;
          title: string;
          html_url: string;
          state: string;
          updated_at: string;
          repository_url: string;
        }>;
      }>(
        installationId,
        "GET",
        `/search/issues?per_page=20&q=${encodeURIComponent(`${clean} ${within}`)}`,
      );
      for (const item of result.items) {
        const repository = item.repository_url.split("/repos/")[1];
        if (only && !only.includes(repository.toLowerCase())) continue;
        if (!(await this.canRead(repository, login))) continue;
        found.push({
          issue: `${repository}#${item.number}`,
          title: item.title,
          url: item.html_url,
          state: item.state,
          updatedAt: item.updated_at,
        });
      }
    }
    return found.slice(0, 30);
  }

  /** An open issue or PR in the repository about the same problem. */
  public async openDuplicate(
    repository: string,
    about: Described,
  ): Promise<{ ref: string; url: string; title: string } | undefined> {
    const [owner, repo] = repository.split("/");
    const terms = about.title.replace(/["\\]/g, " ").trim();
    const result = await this.app.request<{
      items: Array<{
        number: number;
        title: string;
        body?: string | null;
        html_url: string;
      }>;
    }>(
      await this.app.installationFor(owner),
      "GET",
      `/search/issues?per_page=30&q=${encodeURIComponent(`${terms} repo:${repository} is:open`)}`,
      undefined,
      repo,
    );
    const hit = result.items.find((item) => sameProblem(about, item));
    return hit
      ? {
          ref: `${repository}#${hit.number}`,
          url: hit.html_url,
          title: hit.title,
        }
      : undefined;
  }

  /** An open PR by Kado that already covers the issue's change. */
  public async coveringPull(
    owner: string,
    repo: string,
    number: number,
  ): Promise<{ ref: string; url: string; title: string } | undefined> {
    const id = await this.app.installationFor(owner);
    const issue = await this.app.request<Described>(
      id,
      "GET",
      `/repos/${owner}/${repo}/issues/${number}`,
      undefined,
      repo,
    );
    const pulls = await this.app.request<{
      items: Array<{
        number: number;
        title: string;
        body?: string | null;
        html_url: string;
      }>;
    }>(
      id,
      "GET",
      `/search/issues?per_page=30&q=${encodeURIComponent(`repo:${owner}/${repo} is:pr is:open author:${this.kadoLogin}`)}`,
      undefined,
      repo,
    );
    const hit = pulls.items.find(
      (pull) =>
        pull.number !== number &&
        (mentionsIssue(pull, number) || sameProblem(issue, pull)),
    );
    return hit
      ? {
          ref: `${owner}/${repo}#${hit.number}`,
          url: hit.html_url,
          title: hit.title,
        }
      : undefined;
  }

  public async repositories(org: string, login: string | undefined) {
    const result = await this.app.request<{
      repositories: Array<{
        full_name: string;
        archived: boolean;
        pushed_at: string;
      }>;
    }>(
      await this.app.installationFor(org),
      "GET",
      "/installation/repositories?per_page=100",
    );
    const out = [];
    for (const r of result.repositories.filter((repo) => !repo.archived)) {
      if (await this.canRead(r.full_name, login)) {
        out.push({ repository: r.full_name, pushedAt: r.pushed_at });
      }
    }
    return out.sort((a, b) => b.pushedAt.localeCompare(a.pushedAt));
  }

  /** What a repository's own setup says about how Kado should work there. */
  public async repositoryFacts(repository: string) {
    const [owner, repo] = repository.split("/");
    const installationId = await this.app.installationFor(owner);
    const get = <T>(path: string) =>
      this.app
        .request<T>(
          installationId,
          "GET",
          `/repos/${repository}${path}`,
          undefined,
          repo,
        )
        .catch(() => undefined);
    const info = await get<{ default_branch: string }>("");
    const base = info?.default_branch ?? "main";
    const rules = await get<
      Array<{
        type: string;
        parameters?: { required_status_checks?: Array<{ context: string }> };
      }>
    >(`/rules/branches/${encodeURIComponent(base)}`);
    const runs = await get<{ check_runs: Array<{ name: string }> }>(
      `/commits/${encodeURIComponent(base)}/check-runs?per_page=100`,
    );
    const workflows = await get<Array<{ name: string; path: string }>>(
      "/contents/.github/workflows",
    );
    const labels = await get<Array<{ name: string }>>("/labels?per_page=100");
    // Refused means the App can't read them, not that there are none.
    const types = await this.app
      .request<Array<{ name: string; is_enabled?: boolean }>>(
        installationId,
        "GET",
        `/orgs/${owner}/issue-types`,
      )
      .catch((error: unknown) =>
        error instanceof GitHubError && error.status === 404
          ? []
          : ("unreadable" as const),
      );
    const docs = [];
    for (const path of ["CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md"]) {
      if (await get(`/contents/${path}`)) docs.push(path);
    }
    // GitHub reads the first of these it finds.
    let codeOwners: { path: string; text: string } | undefined;
    for (const path of [
      ".github/CODEOWNERS",
      "CODEOWNERS",
      "docs/CODEOWNERS",
    ]) {
      const file = await get<{ content?: string }>(`/contents/${path}`);
      if (file?.content) {
        codeOwners = {
          path,
          text: Buffer.from(file.content, "base64")
            .toString("utf8")
            .slice(0, 4_000),
        };
        break;
      }
    }
    // Who has reviewed lately: the people the team asks.
    const reviewed = await get<Array<{ user?: { login: string } }>>(
      "/pulls/comments?sort=created&direction=desc&per_page=50",
    );
    return {
      repository,
      defaultBranch: base,
      requiredChecks: (rules ?? []).flatMap(
        (r) =>
          r.parameters?.required_status_checks?.map((c) => c.context) ?? [],
      ),
      recentChecks: [...new Set((runs?.check_runs ?? []).map((r) => r.name))],
      workflows: (workflows ?? []).map((w) => w.path),
      labels: (labels ?? []).map((l) => l.name),
      ...(types === "unreadable"
        ? {
            issueTypes: [],
            issueTypesUnreadable: `Kado can't read ${owner}'s issue types: its GitHub App needs the organization's "Issue types" read permission, approved by an owner of ${owner}. Don't tell anyone the organization has none.`,
          }
        : {
            issueTypes: types
              .filter((t) => t.is_enabled !== false)
              .map((t) => t.name),
          }),
      docs,
      ...(codeOwners ? { codeOwners } : {}),
      recentReviewers: [
        ...new Set(
          (reviewed ?? []).flatMap((c) =>
            c.user && !c.user.login.endsWith("[bot]") ? [c.user.login] : [],
          ),
        ),
      ].slice(0, 10),
      settings: (await this.coordinator.getRepository(repository))?.settings,
    };
  }

  /** A file's text from the default branch, or undefined when there's none. */
  public async readFile(repository: string, path: string) {
    const [owner, repo] = repository.split("/");
    const file = await this.app
      .request<{ content?: string; size?: number }>(
        await this.app.installationFor(owner),
        "GET",
        `/repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
        undefined,
        repo,
      )
      .catch((error: unknown) => {
        if (error instanceof GitHubError && error.status === 404) {
          return undefined;
        }
        throw error;
      });
    if (!file) return undefined;
    const text = Buffer.from(file.content ?? "", "base64").toString("utf8");
    return text.length > 20_000 ? `${text.slice(0, 20_000)}\n…(cut)` : text;
  }

  /** An issue's node id and state, from "owner/repo#12". */
  /**
   * What's been happening on an issue or PR: who said what lately, and for
   * a PR its reviews, requested reviewers and whether it can merge.
   */
  public async activity(ref: string) {
    const { owner, repo, number } = parseRef(ref);
    const installationId = await this.app.installationFor(owner);
    const get = <T>(path: string) =>
      this.app.request<T>(
        installationId,
        "GET",
        `/repos/${owner}/${repo}${path}`,
        undefined,
        repo,
      );
    type Comment = {
      user?: { login: string; type?: string } | null;
      body?: string | null;
      created_at?: string;
      submitted_at?: string;
      state?: string;
      path?: string;
    };
    const issue = await get<{
      title: string;
      body?: string | null;
      state: string;
      user?: { login: string } | null;
      assignees?: Array<{ login: string }>;
      pull_request?: unknown;
      updated_at: string;
    }>(`/issues/${number}`);
    const botLogin = (this.app as { botLogin?: string }).botLogin;
    const capComment = (c: Comment) => {
      const body = c.body ?? "";
      const own =
        body.includes("<!-- kado:") ||
        (botLogin !== undefined && c.user?.login === botLogin);
      const limit = own ? BODY_LIMIT : COMMENT_LIMIT;
      return body.length > limit
        ? `${body.slice(0, limit)}${cutNote(limit)}`
        : body;
    };
    const said = (kind: string, c: Comment) => ({
      kind,
      by: c.user?.login ?? "someone",
      bot: c.user?.type === "Bot",
      at: c.submitted_at ?? c.created_at ?? "",
      ...(c.state ? { state: c.state } : {}),
      ...(c.path ? { path: c.path } : {}),
      text: capComment(c),
    });
    const events = (
      await get<Array<Comment>>(`/issues/${number}/comments?per_page=50`)
    ).map((c) => said("comment", c));
    let pull: Record<string, unknown> | undefined;
    if (issue.pull_request) {
      const pr = await get<{
        draft?: boolean;
        merged?: boolean;
        mergeable_state?: string;
        requested_reviewers?: Array<{ login: string }>;
        head: { ref: string };
      }>(`/pulls/${number}`);
      events.push(
        ...(await get<Array<Comment>>(`/pulls/${number}/reviews?per_page=50`))
          .filter((r) => r.state !== "PENDING")
          .map((r) => said("review", r)),
        ...(
          await get<Array<Comment>>(`/pulls/${number}/comments?per_page=50`)
        ).map((c) => said("review_comment", c)),
      );
      pull = {
        draft: Boolean(pr.draft),
        merged: Boolean(pr.merged),
        mergeable: pr.mergeable_state,
        requestedReviewers: (pr.requested_reviewers ?? []).map((r) => r.login),
        branch: pr.head.ref,
      };
    }
    events.sort((a, b) => a.at.localeCompare(b.at));
    const people = events.filter((e) => !e.bot);
    return {
      item: `${owner}/${repo}#${number}`,
      title: issue.title,
      body: capBody(issue.body ?? ""),
      state: issue.state,
      author: issue.user?.login,
      assignees: (issue.assignees ?? []).map((a) => a.login),
      updatedAt: issue.updated_at,
      ...(pull ? { pull } : {}),
      lastSpeaker: events.at(-1)?.by,
      lastPersonAt: people.at(-1)?.at,
      recent: fitTotal(events.slice(-15)),
    };
  }

  public async issue(ref: string) {
    const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(ref.trim());
    if (!match) throw new Refused(`${ref} isn't an issue like owner/repo#12`);
    const [, owner, repo, number] = match;
    return {
      owner,
      repo,
      number: Number(number),
      ...(await this.app.request<{
        node_id: string;
        state: string;
        html_url: string;
        title: string;
      }>(
        await this.app.installationFor(owner),
        "GET",
        `/repos/${owner}/${repo}/issues/${number}`,
        undefined,
        repo,
      )),
    };
  }

  public async createIssue(args: {
    repository: string;
    title: string;
    body: string;
    labels: ReadonlyArray<string>;
    type?: string;
    assignees?: ReadonlyArray<string>;
  }) {
    const [owner, repo] = args.repository.split("/");
    return this.app.request<{
      number: number;
      node_id: string;
      html_url: string;
    }>(
      await this.app.installationFor(owner),
      "POST",
      `/repos/${args.repository}/issues`,
      {
        title: args.title,
        body: args.body,
        ...(args.labels.length ? { labels: args.labels } : {}),
        ...(args.type ? { type: args.type } : {}),
        ...(args.assignees?.length ? { assignees: args.assignees } : {}),
      },
      repo,
    );
  }

  /** The images on an issue or PR, its description's first. */
  public async images(repository: string, number: number) {
    return issueImages(
      this.app,
      await this.app.installationFor(repository.split("/")[0]),
      repository,
      number,
    );
  }

  /** GraphQL as the owner's installation, for what REST can't change. */
  public async ownerGraphql<T = Record<string, unknown>>(
    owner: string,
    query: string,
    variables: Record<string, unknown> = {},
  ) {
    return this.app.graphql<T>(
      await this.app.installationFor(owner),
      query,
      variables,
    );
  }

  /** A plain-text resource in a repository, such as a job's log. */
  public async issueText(owner: string, repo: string, path: string) {
    return this.app.requestText(
      await this.app.installationFor(owner),
      `/repos/${owner}/${repo}${path}`,
      repo,
    );
  }

  public async issueRequest<T = Awaited<ReturnType<GitHubApp["request"]>>>(
    owner: string,
    repo: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    return this.app.request<T>(
      await this.app.installationFor(owner),
      method,
      `/repos/${owner}/${repo}${path}`,
      body,
      repo,
    );
  }

  /**
   * How to change cards on a board for an issue in `contentOwner`: the
   * board's own installation, or the account token across organizations.
   */
  public async boardQuery(board: string, contentOwner: string): Promise<Query> {
    const via = await this.boards.queryFor(
      { board } as BoardRecord,
      contentOwner,
    );
    if (!via) {
      throw new Refused(
        `I can't change cards on ${board} for issues in ${contentOwner}; connect ${this.app.accountLogin} to let me`,
      );
    }
    return via.query;
  }

  public async addToBoard(query: Query, project: Project, contentId: string) {
    const data = await query<{
      addProjectV2ItemById: { item: { id: string } };
    }>(ADD_ITEM, { project: project.id, content: contentId });
    return data.addProjectV2ItemById.item.id;
  }

  public async setColumn(
    query: Query,
    project: Project,
    itemId: string,
    field: string,
    column: string,
  ) {
    const select = project.selects.find((s) => s.name === field);
    const option = select?.options.find(
      (o) => o.name.toLowerCase() === column.toLowerCase(),
    );
    if (!select || !option) {
      throw new Refused(`${field} has no column ${column}`);
    }
    await query(SET_FIELD, {
      project: project.id,
      item: itemId,
      field: select.id,
      value: { singleSelectOptionId: option.id },
    });
  }

  public async setSprint(
    query: Query,
    project: Project,
    itemId: string,
    field: string,
    sprint: "current" | "next" | "none",
  ) {
    const iterations = project.iterations.find((i) => i.name === field);
    if (!iterations) {
      throw new Refused(`the board has no sprint field ${field}`);
    }
    if (sprint === "none") {
      await query(CLEAR_FIELD, {
        project: project.id,
        item: itemId,
        field: iterations.id,
      });
      return undefined;
    }
    const target = sprintsOn(iterations.iterations, this.today())[sprint];
    if (!target) throw new Refused(`there's no ${sprint} sprint on the board`);
    await query(SET_FIELD, {
      project: project.id,
      item: itemId,
      field: iterations.id,
      value: { iterationId: target.id },
    });
    return target.title;
  }

  public async archive(query: Query, project: Project, itemId: string) {
    await query(ARCHIVE, { project: project.id, item: itemId });
  }

  /** The account people assign issues to, so Kado takes them. */
  public get kadoLogin() {
    return this.app.accountLogin;
  }

  public async installationFor(owner: string) {
    return this.app.installationFor(owner);
  }

  public get todayIs() {
    return this.today();
  }
}
