import { fenceUntrusted } from "@kado/protocol";
import type { GitHubApp } from "./app";

/** The most of the conversation put in a prompt, in characters. */
export const CONVERSATION_CHARS = 40_000;
/** The most the summary of the oldest comments may take. */
const SUMMARY_CHARS = 6_000;
/** The longest one comment is quoted in full. */
const ENTRY_CHARS = 3_000;
/** How much of an old comment its summary line keeps. */
const GIST_CHARS = 140;
const COMMITS = 50;

/** One thing said on an issue or PR. */
export interface ConversationEntry {
  /** GitHub's id in the form feedback uses: `comment:1`, `review:2`, `review_comment:3`. */
  readonly id: string;
  readonly kind: "comment" | "review" | "review_comment";
  readonly author: string;
  readonly bot?: boolean;
  readonly at: string;
  readonly body: string;
  /** A review's verdict, such as CHANGES_REQUESTED. */
  readonly state?: string;
  readonly path?: string;
  readonly line?: number;
  /** For a line comment: the thread it is in, and whether that is resolved. */
  readonly thread?: number;
  readonly resolved?: boolean;
  /** A reply in a thread rather than its first comment. */
  readonly reply?: boolean;
}

interface RestUser {
  login?: string;
  type?: string;
}

const THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 100) { nodes { databaseId } } }
      }
    }
  }
}`;

/** The most pages read of one list, so a huge thread can't stall a run. */
const PAGES = 20;

const list = <T>(value: unknown): Array<T> =>
  Array.isArray(value) ? (value as Array<T>) : [];

/**
 * Everything said on an issue or PR, oldest first: comments, reviews and
 * review threads, open or resolved. What can't be read is left out.
 */
export const fetchConversation = async (
  app: Pick<GitHubApp, "request" | "graphql">,
  installationId: number,
  repository: string,
  number: number,
): Promise<Array<ConversationEntry>> => {
  const [owner, name] = repository.split("/");
  // GitHub lists oldest first, so every page is read to reach the newest.
  const get = async <A extends Array<unknown>>(path: string): Promise<A> => {
    const all = [] as unknown as A;
    for (let page = 1; page <= PAGES; page++) {
      const got = await app
        .request<A>(
          installationId,
          "GET",
          `/repos/${repository}/${path}?per_page=100&page=${page}`,
          undefined,
          name,
        )
        .then((v) => list<A[number]>(v))
        .catch(() => [] as Array<A[number]>);
      all.push(...got);
      if (got.length < 100) break;
    }
    return all;
  };
  type Thread = {
    isResolved: boolean;
    comments: { nodes: Array<{ databaseId: number }> };
  };
  const threads = async (): Promise<Array<Thread>> => {
    const all: Array<Thread> = [];
    let after: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      // A failed read leaves the thread states unknown, not the run stuck.
      const d = await (async () =>
        app.graphql<{
          repository?: {
            pullRequest?: {
              reviewThreads?: {
                pageInfo?: { hasNextPage: boolean; endCursor?: string };
                nodes?: Array<Thread>;
              };
            } | null;
          } | null;
        }>(installationId, THREADS, { owner, name, number, after }))().catch(
        () => undefined,
      );
      const t = d?.repository?.pullRequest?.reviewThreads;
      all.push(...(t?.nodes ?? []));
      if (!t?.pageInfo?.hasNextPage || !t.pageInfo.endCursor) break;
      after = t.pageInfo.endCursor;
    }
    return all;
  };
  const [comments, reviews, lines, resolved] = await Promise.all([
    get<
      Array<{
        id: number;
        user?: RestUser;
        body?: string;
        created_at?: string;
      }>
    >(`issues/${number}/comments`),
    get<
      Array<{
        id: number;
        user?: RestUser;
        body?: string;
        state?: string;
        submitted_at?: string;
      }>
    >(`pulls/${number}/reviews`),
    get<
      Array<{
        id: number;
        user?: RestUser;
        body?: string;
        created_at?: string;
        path?: string;
        line?: number | null;
        original_line?: number | null;
        in_reply_to_id?: number;
      }>
    >(`pulls/${number}/comments`),
    threads(),
  ]);
  const resolvedIds = new Set<number>();
  for (const t of resolved) {
    if (t.isResolved) {
      for (const c of t.comments?.nodes ?? []) resolvedIds.add(c.databaseId);
    }
  }
  // A reply belongs to the thread of the comment that started it.
  const roots = new Map<number, number>();
  for (const c of lines) {
    roots.set(c.id, roots.get(c.in_reply_to_id ?? 0) ?? c.id);
  }
  const who = (user?: RestUser) => ({
    author: user?.login ?? "someone",
    ...(user?.type === "Bot" ? { bot: true } : {}),
  });
  const entries: Array<ConversationEntry> = [
    ...comments.map((c) => ({
      id: `comment:${c.id}`,
      kind: "comment" as const,
      ...who(c.user),
      at: c.created_at ?? "",
      body: c.body ?? "",
    })),
    ...reviews
      // A pending review isn't said yet; an empty comment-only one says nothing.
      .filter(
        (r) =>
          r.state !== "PENDING" && (r.body?.trim() || r.state !== "COMMENTED"),
      )
      .map((r) => ({
        id: `review:${r.id}`,
        kind: "review" as const,
        ...who(r.user),
        at: r.submitted_at ?? "",
        body: r.body ?? "",
        ...(r.state ? { state: r.state } : {}),
      })),
    ...lines.map((c) => {
      const thread = roots.get(c.id) ?? c.id;
      const line = c.line ?? c.original_line;
      return {
        id: `review_comment:${c.id}`,
        kind: "review_comment" as const,
        ...who(c.user),
        at: c.created_at ?? "",
        body: c.body ?? "",
        ...(c.path ? { path: c.path } : {}),
        ...(line ? { line } : {}),
        thread,
        resolved: resolvedIds.has(thread),
        ...(thread !== c.id ? { reply: true } : {}),
      };
    }),
  ];
  return entries
    .filter((e) => !e.body.includes("<!-- kado:"))
    .sort((a, b) => a.at.localeCompare(b.at));
};

/** The commits on a PR's branch past its base, newest first, as `git log --oneline`. */
export const fetchBranchLog = async (
  app: Pick<GitHubApp, "request">,
  installationId: number,
  repository: string,
  base: string,
  head: string,
): Promise<Array<string>> => {
  const compare = await app
    .request<{
      commits?: Array<{ sha: string; commit?: { message?: string } }>;
    }>(
      installationId,
      "GET",
      `/repos/${repository}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      undefined,
      repository.split("/")[1],
    )
    .catch(() => undefined);
  return list<{ sha: string; commit?: { message?: string } }>(compare?.commits)
    .map(
      (c) =>
        `${c.sha.slice(0, 7)} ${(c.commit?.message ?? "").split("\n")[0].slice(0, 120)}`,
    )
    .reverse();
};

const ATTACHMENT =
  /!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|<img\b[^>]*?\bsrc="([^"]+)"[^>]*>|\[([^\]]+)\]\((https:\/\/github\.com\/[^)\s]*\/files\/[^)\s]+)\)/gi;

/** The images and files a body carries, one short line each. */
export const attachmentsIn = (body: string): Array<string> =>
  [...body.matchAll(ATTACHMENT)].map((m) => {
    const url = m[2] ?? m[3] ?? m[5];
    const label = (m[1] ?? m[4] ?? "").trim();
    const kind = m[5] ? "file" : "image";
    return `${kind}${label ? ` "${label.slice(0, 80)}"` : ""} ${url.slice(0, 200)}`;
  });

const head = (e: ConversationEntry, point?: number) => {
  const where = e.path
    ? ` on \`${e.path}\`${e.line ? ` line ${e.line}` : ""}`
    : "";
  const kind =
    e.kind === "review"
      ? `review${e.state ? `: ${e.state.toLowerCase().replace(/_/g, " ")}` : ""}`
      : e.kind === "review_comment"
        ? `${e.reply ? "reply" : "review comment"} (thread ${e.resolved ? "resolved" : "open"})`
        : "comment";
  return `@${e.author}${e.bot ? " (automated reviewer)" : ""}, ${e.at}, ${kind}${where}${point ? ` — NEW since your last run: Point ${point}` : ""}`;
};

const full = (e: ConversationEntry, point?: number): string => {
  const body = e.body.trim();
  const attached = attachmentsIn(body);
  return [
    `#### ${head(e, point)}`,
    body.length > ENTRY_CHARS
      ? `${body.slice(0, ENTRY_CHARS)}…`
      : body || "(no text)",
    ...(attached.length
      ? [`Attachments in this comment: ${attached.join("; ")}`]
      : []),
    "",
  ].join("\n");
};

const gist = (e: ConversationEntry): string => {
  const text = e.body.replace(/\s+/g, " ").trim();
  const attached = attachmentsIn(e.body).length;
  return `- ${head(e)}: ${text.slice(0, GIST_CHARS)}${text.length > GIST_CHARS ? "…" : ""}${attached ? ` [${attached} attachment${attached > 1 ? "s" : ""}]` : ""}`;
};

/**
 * The conversation for a prompt, oldest first. The newest comments are kept
 * in full up to the budget; older ones are summarized a line each, and the
 * oldest of those are folded into a count when even that is too long.
 * `points` maps the ids of feedback this run acts on to their point number.
 */
export const renderConversation = (
  entries: ReadonlyArray<ConversationEntry>,
  points: ReadonlyMap<string, number> = new Map(),
  budget = CONVERSATION_CHARS,
): string => {
  if (entries.length === 0) return "";
  const sizes = entries.map((e) => full(e, points.get(e.id)).length);
  let used = 0;
  let from = entries.length;
  while (from > 0) {
    // What this run acts on is always in full, however long the thread.
    const must = points.has(entries[from - 1].id);
    if (!must && used + sizes[from - 1] > budget) break;
    used += sizes[from - 1];
    from--;
  }
  const older = entries.slice(0, from);
  const summary: Array<string> = [];
  let taken = 0;
  let folded = 0;
  for (let i = older.length - 1; i >= 0; i--) {
    const line = gist(older[i]);
    if (taken + line.length > SUMMARY_CHARS) {
      folded = i + 1;
      break;
    }
    taken += line.length;
    summary.unshift(line);
  }
  const lost = older.slice(0, folded);
  return [
    ...(older.length
      ? [
          `The ${older.length} oldest ${older.length > 1 ? "comments are" : "comment is"} summarized, a line each; the rest follow in full.`,
          "",
          ...(lost.length
            ? [
                `- (${lost.length} older comments from ${lost[0].at} to ${lost.at(-1)!.at}, by ${[...new Set(lost.map((e) => `@${e.author}`))].slice(0, 8).join(", ")}, not shown)`,
              ]
            : []),
          ...summary,
          "",
        ]
      : []),
    ...entries.slice(from).map((e) => full(e, points.get(e.id))),
  ]
    .join("\n")
    .trim();
};

/**
 * The prompt section for a run: the whole conversation, the branch's
 * commits, and how to weigh them.
 */
export const conversationSection = (args: {
  readonly entries: ReadonlyArray<ConversationEntry>;
  readonly commits?: ReadonlyArray<string>;
  readonly base?: string;
  readonly points?: ReadonlyMap<string, number>;
}): Array<string> => {
  const text = renderConversation(args.entries, args.points);
  const commits = args.commits ?? [];
  if (!text && commits.length === 0) return [];
  return [
    ...(text
      ? [
          "## The whole conversation",
          "",
          "Everything said here so far, oldest first, with who and when. Read it all before you act: the issue's own text can be out of date, and a screenshot may show how things were before, not what is asked for. What was agreed earlier still stands unless someone later changed it.",
          "",
          fenceUntrusted(text, "the conversation on GitHub"),
          "",
        ]
      : []),
    ...(commits.length
      ? [
          `## Commits on this branch${args.base ? ` past \`${args.base}\`` : ""}`,
          "",
          fenceUntrusted(
            [
              ...commits.slice(0, COMMITS),
              ...(commits.length > COMMITS
                ? [`… and ${commits.length - COMMITS} older`]
                : []),
            ].join("\n"),
            "the branch's commit subjects",
          ),
          "",
        ]
      : []),
  ];
};
