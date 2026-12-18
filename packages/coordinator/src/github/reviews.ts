import type { JsonValue } from "@kado/protocol";
import { z } from "zod";
import type { CreateTaskInput, StoredAttachment } from "../coordinator";
import { CoordinatorError } from "../errors";
import { isPermissionError } from "./app";

/** The diff a review is given, at most; the rest is left for the checkout. */
const DIFF_CHARS = 60_000;

/** How a review asks GitHub: GET a path under the PR's repository. */
export type RepoGet = <T>(path: string) => Promise<T>;

export interface PullFile {
  readonly filename: string;
  readonly status: string;
  readonly patch?: string;
}

const PullFileSchema = z.looseObject({
  filename: z.string().min(1),
  status: z.string().default("modified"),
  patch: z.string().optional(),
});

const PullFilesSchema = z.array(PullFileSchema);

const ReviewPullSchema = z.looseObject({
  title: z.string(),
  body: z.string().nullish(),
  html_url: z.string().min(1),
  state: z.string().optional(),
  head: z.looseObject({
    sha: z.string().min(1),
    ref: z.string().min(1),
  }),
  base: z.looseObject({
    ref: z.string().min(1),
  }),
});

const ReviewLiveStateSchema = z.looseObject({
  state: z.string().min(1),
  head: z.looseObject({
    sha: z.string().min(1),
  }),
});

const ReviewPostResultSchema = z.looseObject({
  html_url: z.string().optional(),
});

/** GitHub lists at most 3000 files of a PR, 100 a page. */
const FILE_PAGES = 30;

/** Every file of a PR, page by page; what a failed page leaves out stays in the checkout. */
export const pullFiles = async (
  get: RepoGet,
  number: number,
): Promise<Array<PullFile>> => {
  const files: Array<PullFile> = [];
  for (let page = 1; page <= FILE_PAGES; page++) {
    const batch = await get<unknown>(
      `/pulls/${number}/files?per_page=100&page=${page}`,
    )
      .then((raw) => PullFilesSchema.parse(raw))
      .catch((error: unknown) => {
        if (isPermissionError(error) || error instanceof z.ZodError) {
          throw error;
        }
        return [] as Array<PullFile>;
      });
    files.push(...batch);
    if (batch.length < 100) {
      break;
    }
  }
  return files;
};

/** "please review", "review this", "can you review?" once Kado's name is out. */
export const REVIEW =
  /^\s*(?:(?:can|could)\s+you\s+|please\s+)?review(?:\s+(?:this|it|that)(?:\s+(?:pr|pull\s+request))?|\s+(?:the\s+)?(?:pr|pull\s+request))?(?:\s+please)?\s*[.!?]*\s*$/i;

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
  const pr = ReviewPullSchema.parse(
    await args.get<unknown>(`/pulls/${args.number}`),
  );
  if (pr.state && pr.state.toLowerCase() !== "open") {
    throw new CoordinatorError(
      "conflict",
      `PR #${args.number} is ${pr.state}, not open`,
    );
  }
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
    ...(args.attachments?.length ? { attachments: [...args.attachments] } : {}),
  };
};

/**
 * The review an agent wrote: the last JSON object in its message with a
 * `summary`, and its inline comments. Without one, the whole message is
 * the summary.
 */
/** A single inline review comment emitted inside a reviewer's JSON block. */
const ReviewCommentEntry = z.object({
  path: z.string(),
  line: z.coerce.number().int().positive(),
  body: z.string(),
});

export type ReviewComment = z.infer<typeof ReviewCommentEntry>;

/** A reviewer's JSON block: summary must be a string and blocking a boolean if present. */
const ReviewBlock = z.object({
  summary: z.string(),
  comments: z.array(z.json()).nullish(),
  blocking: z.boolean().optional(),
});

/** Read one balanced JSON object starting at `start` (must point to `{`). */
export const balancedObjectAt = (
  text: string,
  start: number,
): string | undefined => {
  if (text[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
};

/**
 * Extract candidate JSON object blocks from an agent message: fenced JSON
 * blocks (supporting nested backticks inside string values), plus a standalone
 * unfenced JSON object when the entire message is one JSON payload.
 */
export const jsonBlocksOf = (message: string): Array<string> => {
  const blocks: Array<string> = [];
  const fenceOpen = /(?:^|\r?\n)```(?:json)?[ \t]*(?:\r?\n)?[ \t]*(?=\{)/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceOpen.exec(message)) !== null) {
    const objStart = match.index + match[0].length;
    const obj = balancedObjectAt(message, objStart);
    if (!obj) continue;
    const after = message.slice(objStart + obj.length);
    if (/^\s*```(?=[ \t]*(?:\r?\n|$))/.test(after)) {
      blocks.push(obj);
      fenceOpen.lastIndex = objStart + obj.length;
    }
  }
  if (!blocks.length) {
    const trimmed = message.trim();
    if (trimmed.startsWith("{") && balancedObjectAt(trimmed, 0) === trimmed) {
      blocks.push(trimmed);
    }
  }
  return blocks.reverse();
};

export const reviewOf = (
  message: string,
): {
  summary: string;
  comments: Array<ReviewComment>;
  /** The reviewer found problems that must be fixed before people look. */
  blocking?: boolean;
  /** True when a valid structured JSON review payload was parsed. */
  structured: boolean;
} => {
  for (const block of jsonBlocksOf(message)) {
    try {
      const parsed = ReviewBlock.safeParse(JSON.parse(block));
      if (!parsed.success) continue;
      return {
        structured: true,
        ...(parsed.data.blocking === true ? { blocking: true } : {}),
        summary: parsed.data.summary.trim(),
        comments: (parsed.data.comments ?? [])
          .flatMap((c) => {
            const entry = ReviewCommentEntry.safeParse(c);
            if (!entry.success) return [];
            const body = entry.data.body.trim();
            return body
              ? [{ path: entry.data.path, line: entry.data.line, body }]
              : [];
          })
          .slice(0, 50),
      };
    } catch {
      // Not a valid review payload; keep looking.
    }
  }
  return { structured: false, summary: message.trim(), comments: [] };
};

/** Optional pre-action verification hook for `postReview`. */
export interface PostReviewOptions {
  readonly verify?: boolean | ((path: string) => Promise<unknown>);
}

/**
 * Re-check live PR state and head SHA before applying a review verdict.
 * Throws `CoordinatorError("conflict")` if the PR closed, merged, or moved.
 */
export const verifyPullHeadForReview = async (
  get: (path: string) => Promise<unknown>,
  number: number,
  expectedHeadSha: string,
): Promise<void> => {
  const live = ReviewLiveStateSchema.parse(await get(`/pulls/${number}`));
  if (live.state.toLowerCase() !== "open") {
    throw new CoordinatorError(
      "conflict",
      `PR #${number} is ${live.state}; aborting stale review`,
    );
  }
  if (live.head.sha !== expectedHeadSha) {
    throw new CoordinatorError(
      "conflict",
      `PR #${number} head moved from ${expectedHeadSha.slice(0, 7)} to ${live.head.sha.slice(0, 7)}`,
    );
  }
};

/**
 * Post a review on the PR. Always a comment: whatever the agent wrote, it
 * never approves and never requests changes. Inline comments GitHub won't
 * place (a line outside the diff) go into the summary instead.
 */
export const postReview = async (
  request: (method: string, path: string, body?: JsonValue) => Promise<unknown>,
  number: number,
  headSha: string,
  review: { summary: string; comments: ReadonlyArray<ReviewComment> },
  options?: PostReviewOptions,
): Promise<string | undefined> => {
  if (options?.verify) {
    const get =
      typeof options.verify === "function"
        ? options.verify
        : (path: string) => request("GET", path);
    await verifyPullHeadForReview(get, number, headSha);
  }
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
    });
  try {
    return ReviewPostResultSchema.parse(
      await post(review.summary, review.comments),
    ).html_url;
  } catch (error) {
    if (
      isPermissionError(error) ||
      error instanceof z.ZodError ||
      !review.comments.length
    ) {
      throw error;
    }
    const inline = review.comments
      .map((c) => `- \`${c.path}\` line ${c.line}: ${c.body}`)
      .join("\n");
    return ReviewPostResultSchema.parse(
      await post(`${review.summary}\n\n${inline}`, []),
    ).html_url;
  }
};
