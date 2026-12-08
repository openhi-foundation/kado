import type { CreateTaskInput, StoredAttachment } from "../coordinator";

/** The diff a review is given, at most; the rest is left for the checkout. */
const DIFF_CHARS = 60_000;

/** How a review asks GitHub: GET a path under the PR's repository. */
export type RepoGet = <T>(path: string) => Promise<T>;

export interface PullFile {
  readonly filename: string;
  readonly status: string;
  readonly patch?: string;
}

/** GitHub lists at most 3000 files of a PR, 100 a page. */
const FILE_PAGES = 30;

/** Every file of a PR, page by page; what a failed page leaves out stays in the checkout. */
export const pullFiles = async (
  get: RepoGet,
  number: number,
): Promise<Array<PullFile>> => {
  const files: Array<PullFile> = [];
  for (let page = 1; page <= FILE_PAGES; page++) {
    const batch = await get<Array<PullFile>>(
      `/pulls/${number}/files?per_page=100&page=${page}`,
    ).catch(() => [] as Array<PullFile>);
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
};

/** "please review", "review this", "can you review?" once Kado's name is out. */
export const REVIEW = /^\s*(?:(?:can|could)\s+you\s+|please\s+)?review\b/i;

/**
 * A review of a PR as a task: its head checked out, its diff and
 * description in the instructions. Comment-only: Kado never approves and
 * never requests changes.
 */
export const reviewTask = async (args: {
  readonly get: RepoGet;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly requestedBy: string;
  readonly deliveryId: string;
  /** A Slack thread to tell when it's posted. */
  readonly thread?: { team: string; channel: string; threadTs: string };
  /** The PR's images, such as UI screenshots in its description. */
  readonly attachments?: ReadonlyArray<StoredAttachment>;
}): Promise<CreateTaskInput> => {
  const pr = await args.get<{
    title: string;
    body?: string | null;
    html_url: string;
    head: { sha: string; ref: string };
    base: { ref: string };
  }>(`/pulls/${args.number}`);
  const files = await pullFiles(args.get, args.number);
  let diff = "";
  for (const f of files) {
    const part = `--- ${f.filename} (${f.status})\n${f.patch ?? "(no text diff)"}\n`;
    if (diff.length + part.length > DIFF_CHARS) {
      diff += `\n(${files.length} files in all; the rest are in the checkout)\n`;
      break;
    }
    diff += part;
  }
  const repository = `${args.owner}/${args.repo}`;
  return {
    kind: "review",
    source: {
      kind: "github",
      deliveryId: args.deliveryId,
      link: pr.html_url,
      context: {
        installationId: args.installationId,
        owner: args.owner,
        repo: args.repo,
        defaultBranch: pr.base.ref,
        pullNumber: args.number,
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        review: 1,
        requestedBy: args.requestedBy,
        ...(args.thread
          ? {
              team: args.thread.team,
              channel: args.thread.channel,
              threadTs: args.thread.threadTs,
            }
          : {}),
      },
    },
    title: `Review ${repository}#${args.number}: ${pr.title}`.slice(0, 200),
    instructions: [
      `Review pull request ${repository}#${args.number}: ${pr.title}`,
      "",
      pr.body?.trim() || "(no description)",
      "",
      `It merges ${pr.head.ref} into ${pr.base.ref}. The checkout is its head, ${pr.head.sha.slice(0, 7)}.`,
      `@${args.requestedBy} asked for the review.`,
      "",
      "## The diff",
      "",
      "```diff",
      diff.trim() || "(no files)",
      "```",
    ].join("\n"),
    repository,
    baseRef: pr.head.sha,
    ...(args.attachments?.length ? { attachments: args.attachments } : {}),
  };
};

export interface ReviewComment {
  readonly path: string;
  readonly line: number;
  readonly body: string;
}

/**
 * The review an agent wrote: the last JSON object in its message with a
 * `summary`, and its inline comments. Without one, the whole message is
 * the summary.
 */
export const reviewOf = (
  message: string,
): {
  summary: string;
  comments: Array<ReviewComment>;
  /** The reviewer found problems that must be fixed before people look. */
  blocking?: boolean;
} => {
  const blocks = [...message.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)]
    .map((m) => m[1])
    .reverse();
  for (const block of blocks) {
    try {
      const parsed = JSON.parse(block) as {
        summary?: unknown;
        comments?: Array<Record<string, unknown>>;
        blocking?: unknown;
      };
      if (typeof parsed.summary !== "string") continue;
      return {
        ...(parsed.blocking === true ? { blocking: true } : {}),
        summary: parsed.summary.trim(),
        comments: (parsed.comments ?? [])
          .filter(
            (c) =>
              typeof c.path === "string" &&
              Number.isInteger(Number(c.line)) &&
              Number(c.line) > 0 &&
              typeof c.body === "string" &&
              String(c.body).trim(),
          )
          .slice(0, 50)
          .map((c) => ({
            path: String(c.path),
            line: Number(c.line),
            body: String(c.body).trim(),
          })),
      };
    } catch {
      // Not the review; keep looking.
    }
  }
  return { summary: message.trim(), comments: [] };
};

/**
 * Post a review on the PR. Always a comment: whatever the agent wrote, it
 * never approves and never requests changes. Inline comments GitHub won't
 * place (a line outside the diff) go into the summary instead.
 */
export const postReview = async (
  request: (method: string, path: string, body?: unknown) => Promise<unknown>,
  number: number,
  headSha: string,
  review: { summary: string; comments: ReadonlyArray<ReviewComment> },
): Promise<string | undefined> => {
  const post = (body: string, comments: ReadonlyArray<ReviewComment>) =>
    request("POST", `/pulls/${number}/reviews`, {
      commit_id: headSha,
      event: "COMMENT",
      body,
      ...(comments.length
        ? {
            comments: comments.map((c) => ({
              path: c.path,
              line: c.line,
              side: "RIGHT",
              body: c.body,
            })),
          }
        : {}),
    }) as Promise<{ html_url?: string }>;
  try {
    return (await post(review.summary, review.comments)).html_url;
  } catch (error) {
    if (!review.comments.length) throw error;
    const inline = review.comments
      .map((c) => `- \`${c.path}\` line ${c.line}: ${c.body}`)
      .join("\n");
    return (await post(`${review.summary}\n\n${inline}`, [])).html_url;
  }
};
