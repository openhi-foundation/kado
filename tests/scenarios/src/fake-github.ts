import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly body: z.infer<typeof RequestBody> | undefined;
}

interface Comment {
  id: number;
  issue: number;
  body: string;
}

interface PullRequest {
  number: number;
  html_url: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

/**
 * Just enough of the GitHub REST API to exercise Kado's App: installation
 * tokens, membership checks, issue comments, the Git Data API, and pull
 * requests. Every request is recorded for assertions.
 */
const FAKE_OPTIONS = [
  { id: "O_ice", name: "Icebox" },
  { id: "O_fridge", name: "Fridge" },
  { id: "O_doing", name: "Doing" },
  { id: "O_review", name: "Review" },
];

/** A request's body as the fake records it: any JSON. */
const RequestBody = z.json();

export class FakeGitHub {
  public readonly requests: Array<RecordedRequest> = [];
  public readonly comments = new Map<number, Comment>();
  public readonly pulls: Array<PullRequest> = [];
  public readonly refs = new Map<string, string>();
  public readonly commits = new Map<
    string,
    { tree: string; parents: Array<string>; message: string }
  >();
  public readonly trees = new Map<
    string,
    { base_tree: string; tree: Array<Record<string, unknown>> }
  >();
  public readonly blobs = new Map<string, string>();
  public members = new Set<string>(["dana"]);
  public assignees = new Set<string>(["kado"]);
  /** Check runs on every PR's head commit, by name: a conclusion, or null while running. */
  public checkRuns = new Map<string, string | null>();
  /** Make the next PATCHes of a comment fail, to test recovery. */
  public failCommentPatches = 0;
  /** acme's project board 1: cards by content id, and the moves made. */
  public board = {
    cards: new Map<string, string>(),
    /** Each card's Status, by item id. */
    columns: new Map<string, string>(),
    moves: [] as Array<{ item: string; value: Record<string, unknown> }>,
  };
  public app = {
    slug: "kado",
    name: "kado",
    html_url: "https://github.example/apps/kado",
    owner: { login: "openhi-foundation", type: "Organization" } as {
      login: string;
      type: string;
    } | null,
    permissions: {} as Record<string, string>,
    events: [] as Array<string>,
  };
  public hookConfig: Record<string, unknown> = {
    url: "https://old.example/hook",
    content_type: "json",
  };
  public installations = [
    {
      id: 42,
      account: { login: "acme", type: "Organization" },
      repository_selection: "selected",
    },
  ];
  private server?: Server;
  private nextId = 1;
  public url = "";

  public async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? RequestBody.parse(JSON.parse(raw)) : undefined;
        const url = new URL(req.url ?? "/", "http://x");
        this.requests.push({
          method: req.method ?? "GET",
          path: url.pathname + url.search,
          authorization: req.headers.authorization,
          body,
        });
        const [status, payload] = this.route(
          req.method ?? "GET",
          url,
          body as Record<string, unknown>,
          req.headers.authorization,
        );
        res.writeHead(status, { "content-type": "application/json" });
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      });
    });
    await new Promise<void>((r) => {
      this.server!.listen(0, "127.0.0.1", r);
    });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  public async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => {
      if (this.server) {
        this.server.close(() => r());
      } else {
        r();
      }
    });
  }

  private id() {
    return this.nextId++;
  }

  private sha(prefix: string) {
    return `${prefix}${String(this.id()).padStart(40 - prefix.length, "0")}`.slice(
      0,
      40,
    );
  }

  /** Just enough of GitHub's project board API for Kado's board moves. */
  private graphql(body: Record<string, unknown>) {
    const query = String(body.query);
    const variables = (body.variables ?? {}) as Record<string, unknown>;
    if (query.includes("repositoryOwner")) {
      return {
        data: {
          repositoryOwner: {
            projectV2: {
              id: "P_1",
              fields: {
                nodes: [
                  {
                    __typename: "ProjectV2SingleSelectField",
                    id: "F_status",
                    name: "Status",
                    options: FAKE_OPTIONS,
                  },
                ],
              },
            },
          },
        },
      };
    }
    if (query.includes("items(first")) {
      return {
        data: {
          node: {
            items: {
              totalCount: this.board.cards.size,
              nodes: [...this.board.cards].map(([content, item]) => ({
                id: item,
                content: { __typename: "Issue", id: content },
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (query.includes("statusCheckRollup")) {
      const pr = this.pulls.find((p) => p.number === variables.number);
      const sha = "f".repeat(40);
      return {
        data: {
          repository: {
            pullRequest: pr && {
              id: `PR_${pr.number}`,
              isDraft: pr.draft,
              mergeable: "MERGEABLE",
              baseRefName: "main",
              state: "OPEN",
              headRefOid: sha,
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: sha,
                      statusCheckRollup: {
                        contexts: {
                          nodes: [...this.checkRuns].map(
                            ([name, conclusion]) => ({
                              __typename: "CheckRun",
                              name,
                              status: conclusion ? "COMPLETED" : "IN_PROGRESS",
                              conclusion,
                              startedAt: "2026-10-27T00:00:00Z",
                            }),
                          ),
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }
    if (query.includes("markPullRequestReadyForReview")) {
      const pr = this.pulls.find((p) => `PR_${p.number}` === variables.id);
      if (pr) pr.draft = false;
      return { data: { markPullRequestReadyForReview: { pullRequest: {} } } };
    }
    if (query.includes("fieldValueByName")) {
      const name = this.board.columns.get(String(variables.item));
      return { data: { node: { fieldValueByName: name ? { name } : null } } };
    }
    if (query.includes("updateProjectV2ItemFieldValue")) {
      const value = variables.value as { singleSelectOptionId?: string };
      const option = FAKE_OPTIONS.find(
        (o) => o.id === value.singleSelectOptionId,
      );
      if (option) this.board.columns.set(String(variables.item), option.name);
      this.board.moves.push({
        item: String(variables.item),
        value: variables.value as Record<string, unknown>,
      });
      return { data: { updateProjectV2ItemFieldValue: { projectV2Item: {} } } };
    }
    return { errors: [{ message: "fake GitHub has no such query" }] };
  }

  private route(
    method: string,
    url: URL,
    body: Record<string, unknown>,
    auth?: string,
  ): [number, unknown?] {
    const p = url.pathname;
    let m: RegExpExecArray | null;

    if (
      (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p)) &&
      method === "POST"
    ) {
      if (!auth?.startsWith("Bearer ") || auth.split(".").length !== 3) {
        return [401, { message: "bad jwt" }];
      }
      return [
        201,
        {
          token: `ghs_test_${m[1]}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        },
      ];
    }
    if (p.startsWith("/app")) {
      if (!auth?.startsWith("Bearer ") || auth.split(".").length !== 3) {
        return [401, { message: "bad jwt" }];
      }
      if (p === "/app" && method === "GET") return [200, this.app];
      if (p === "/app/hook/config" && method === "GET") {
        return [200, this.hookConfig];
      }
      if (p === "/app/hook/config" && method === "PATCH") {
        this.hookConfig = { ...this.hookConfig, ...body };
        return [200, this.hookConfig];
      }
      if (p === "/app/installations" && method === "GET") {
        return [200, this.installations];
      }
    }
    if ((m = /^\/orgs\/([^/]+)\/installation$/.exec(p)) && method === "GET") {
      const found = this.installations.find((i) => i.account.login === m![1]);
      return found ? [200, { id: found.id }] : [404, { message: "Not Found" }];
    }
    if (!auth?.startsWith("token ghs_test_")) {
      return [401, { message: "installation token required" }];
    }

    if (p === "/graphql" && method === "POST") return [200, this.graphql(body)];
    if ((m = /^\/orgs\/[^/]+\/members\/([^/]+)$/.exec(p))) {
      return [this.members.has(decodeURIComponent(m[1])) ? 204 : 404];
    }
    if (
      (m = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(p)) &&
      method === "POST"
    ) {
      const comment = {
        id: this.id(),
        issue: Number(m[1]),
        body: String(body.body),
      };
      this.comments.set(comment.id, comment);
      return [201, comment];
    }
    if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(p) && method === "GET") {
      return [
        200,
        { assignees: [...this.assignees].map((login) => ({ login })) },
      ];
    }
    if ((m = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(p))) {
      const comment = this.comments.get(Number(m[1]));
      if (!comment) return [404, { message: "Not Found" }];
      if (method === "GET") return [200, comment];
      if (method === "PATCH") {
        if (this.failCommentPatches > 0) {
          this.failCommentPatches--;
          return [502, { message: "Bad Gateway" }];
        }
        comment.body = String(body.body);
        return [200, comment];
      }
      if (method === "DELETE") {
        this.comments.delete(comment.id);
        return [204];
      }
    }
    if (
      (m = /^\/repos\/[^/]+\/[^/]+\/git\/commits\/([0-9a-f]+)$/.exec(p)) &&
      method === "GET"
    ) {
      return [200, { sha: m[1], tree: { sha: `tree-of-${m[1].slice(0, 8)}` } }];
    }
    if (/\/git\/blobs$/.test(p) && method === "POST") {
      const sha = this.sha("b");
      this.blobs.set(
        sha,
        Buffer.from(String(body.content), "base64").toString("utf8"),
      );
      return [201, { sha }];
    }
    if (/\/git\/trees$/.test(p) && method === "POST") {
      const sha = this.sha("t");
      this.trees.set(sha, body as never);
      return [201, { sha }];
    }
    if (/\/git\/commits$/.test(p) && method === "POST") {
      const sha = this.sha("c");
      this.commits.set(sha, body as never);
      return [201, { sha }];
    }
    if (/\/git\/refs$/.test(p) && method === "POST") {
      const ref = String(body.ref);
      if (this.refs.has(ref)) {
        return [422, { message: "Reference already exists" }];
      }
      this.refs.set(ref, String(body.sha));
      return [201, { ref }];
    }
    if ((m = /\/git\/refs\/(heads\/.+)$/.exec(p)) && method === "PATCH") {
      this.refs.set(`refs/${m[1]}`, String(body.sha));
      return [200, {}];
    }
    if (p.endsWith("/pulls") && method === "GET") {
      const page = Number(url.searchParams.get("page") ?? "1");

      if (page > 1) {
        return [200, []];
      }

      const rawHead = url.searchParams.get("head");
      const colon = rawHead ? rawHead.indexOf(":") : -1;
      const head =
        rawHead === null
          ? undefined
          : colon >= 0
            ? rawHead.slice(colon + 1)
            : rawHead;
      const list =
        head !== undefined
          ? this.pulls.filter((pr) => pr.head === head)
          : this.pulls;

      return [200, list.map((pr) => this.pullWire(pr))];
    }

    const pullMatch = /\/pulls\/(\d+)$/.exec(p);

    if (pullMatch && method === "GET") {
      const pr = this.pulls.find(
        (entry) => entry.number === Number(pullMatch[1]),
      );

      return pr ? [200, this.pullWire(pr)] : [404, { message: "Not Found" }];
    }

    const pullFilesMatch = /\/pulls\/(\d+)\/files$/.exec(p);

    if (pullFilesMatch && method === "GET") {
      const pr = this.pulls.find(
        (entry) => entry.number === Number(pullFilesMatch[1]),
      );

      return pr ? [200, []] : [404, { message: "Not Found" }];
    }

    if (p.endsWith("/pulls") && method === "POST") {
      if (this.pulls.some((pr) => pr.head === body.head)) {
        return [422, { message: "A pull request already exists" }];
      }

      const number = 100 + this.pulls.length;
      const pr: PullRequest = {
        number,
        html_url: `https://github.example/acme/app/pull/${number}`,
        head: String(body.head),
        base: String(body.base),
        title: String(body.title),
        body: String(body.body),
        draft: Boolean(body.draft),
      };

      this.pulls.push(pr);

      return [201, this.pullWire(pr)];
    }

    return [404, { message: `fake GitHub has no route for ${method} ${p}` }];
  }

  private pullWire(pr: PullRequest) {
    const sha = this.refs.get(`refs/heads/${pr.head}`) ?? "f".repeat(40);

    return {
      ...pr,
      state: "open",
      head: { ref: pr.head, sha },
      base: { ref: pr.base },
    };
  }
}

/**
 * Sign and send a webhook the way GitHub does.
 */
export const sendWebhook = async (args: {
  url: string;
  secret: string;
  event: string;
  deliveryId: string;
  payload: unknown;
  signature?: string;
}) => {
  const body = JSON.stringify(args.payload);
  const signature =
    args.signature ??
    `sha256=${createHmac("sha256", args.secret).update(body).digest("hex")}`;
  const send = () =>
    fetch(new URL("/v1/ingress/github", args.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": args.event,
        "x-github-delivery": args.deliveryId,
        "x-hub-signature-256": signature,
      },
      body,
    });
  const response = await send().catch(() => send());
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
};

export const issuePayload = (args: {
  action: string;
  sender: string;
  senderType?: string;
  assignee?: string;
  issueBody?: string;
  comment?: string;
  labels?: Array<string>;
  state?: string;
}) => ({
  action: args.action,
  installation: { id: 42 },
  repository: {
    id: 7,
    name: "app",
    full_name: "acme/app",
    default_branch: "main",
    owner: { login: "acme", type: "Organization" },
  },
  sender: { login: args.sender, type: args.senderType ?? "User" },
  issue: {
    node_id: "I_12",
    number: 12,
    title: "Add a greeting file",
    body: args.issueBody ?? "",
    html_url: "https://github.example/acme/app/issues/12",
    labels: (args.labels ?? []).map((name) => ({ name })),
    state: args.state ?? "open",
  },
  ...(args.assignee ? { assignee: { login: args.assignee } } : {}),
  ...(args.comment
    ? {
        comment: {
          id: 900,
          body: args.comment,
          user: { login: args.sender, type: args.senderType ?? "User" },
          html_url: "https://github.example/acme/app/issues/12#c",
        },
      }
    : {}),
});
