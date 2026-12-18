import type { PullRequestRecord } from "../../coordinator";
import { errorMessage } from "../../substrate/utils/strings";
import type { RepoGet, PullFile } from "../reviews";
import type { LeadActions, Where } from "./activity";
import type { Issue, Remark } from "./remarks";
import { remarkLine, reviewThreads } from "./remarks";

export type LeadFile = {
  -readonly [K in keyof Pick<PullFile, "filename" | "patch">]: PullFile[K];
};

const cardText = (issue: Issue) =>
  `${issue.title ?? ""}\n\n${issue.body ?? ""}`.trim();

export async function readIssue(
  ctx: LeadActions,
  where: Where,
  number: number | undefined,
) {
  if (!number) {
    return { card: "", thread: "" };
  }

  const base = `/repos/${where.owner}/${where.repo}/issues/${number}`;

  try {
    const issue = await ctx.app.request<Issue>(
      where.installationId,
      "GET",
      base,
      undefined,
      where.repo,
    );

    const comments = await ctx.app.request<Array<Remark>>(
      where.installationId,
      "GET",
      `${base}/comments?per_page=30`,
      undefined,
      where.repo,
    );

    return {
      card: cardText(issue),
      thread: (Array.isArray(comments) ? comments : [])
        .map((c) => remarkLine(c, "comment"))
        .filter(Boolean)
        .join("\n\n"),
    };
  } catch (error) {
    ctx.log({
      msg: "kado.lead_read_failed",
      issue: `${where.owner}/${where.repo}#${number}`,
      error: errorMessage(error),
    });

    return { card: "", thread: "" };
  }
}

async function readPullFiles(get: RepoGet, base: string) {
  const all: LeadFile[] = [];

  let more = true;

  async function readPage(page: number) {
    const got = await get<LeadFile[]>(
      `${base}/files?per_page=100&page=${page}`,
    );

    const list = Array.isArray(got) ? got : [];
    all.push(...list);

    more = list.length >= 100;
  }

  for (let page = 1; more && page <= 3; page++) {
    await readPage(page);
  }

  return { all, more };
}

async function pullSource(ctx: LeadActions, record: PullRequestRecord) {
  const task = await ctx.coordinator.getTask(record.taskId);

  const first = task?.assignmentIds[0]
    ? await ctx.coordinator.getAssignment(task.assignmentIds[0])
    : undefined;

  return first?.source.context;
}

async function pullCard(
  ctx: LeadActions,
  where: Where,
  record: PullRequestRecord,
) {
  const source = await pullSource(ctx, record);

  if (!source?.issueNumber) {
    return "";
  }

  return (
    await ctx.read(
      {
        installationId: where.installationId,
        owner: String(source.owner ?? where.owner),
        repo: String(source.repo ?? where.repo),
      },
      Number(source.issueNumber),
    )
  ).card;
}

export async function pullDetails(
  ctx: LeadActions,
  where: Where,
  record: PullRequestRecord,
) {
  const base = `/repos/${record.repository}/pulls/${record.number}`;

  const get = <T>(path: string) =>
    ctx.app.request<T>(
      where.installationId,
      "GET",
      path,
      undefined,
      where.repo,
    );

  const [pull, fetched, reviews, inline, comments] = await Promise.all([
    get<Issue>(base),
    readPullFiles(get, base),
    get<Array<Remark>>(`${base}/reviews?per_page=50`),
    get<Array<Remark>>(`${base}/comments?per_page=100`),
    get<Array<Remark>>(
      `/repos/${record.repository}/issues/${record.number}/comments?per_page=50`,
    ),
  ]);

  const card = await pullCard(ctx, where, record);

  return {
    pull,
    fetched,
    card,
    threads: reviewThreads(reviews, inline, comments),
  };
}
