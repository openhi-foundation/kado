import { MAX_QA_STEPS } from "@kado/protocol";
import {
  qaConversation,
  type Coordinator,
  type TaskRecord,
} from "../coordinator";
import {
  conversationOf,
  Refused,
  type AssistantContext,
  type Tool,
} from "./assistant";
import { parseRef, type AssistantGitHub } from "./github";
import type { Proposals } from "./proposals";
import type { FoundImage } from "../attachments";
import { GitHubError } from "../github/app";
import { excerpt } from "../github/fixes";
import type { GitHubFollowUps } from "../github/followups";
import type { QaStarter } from "../github/qa";
import { listed, waitRefsOf } from "../github/questions";
import { reviewTask } from "../github/reviews";
import type { DependencyWaits } from "../github/waits";
import { newId } from "../ids";
import type { SecretStore } from "../secrets";
import { z } from "zod";
import { textValue } from "../text";

/** GitHub's open milestones, as far as finding one by title goes. */
const OpenMilestones = z.array(
  z.object({ number: z.number(), title: z.string() }),
);

/** GitHub's open PRs on a base, as far as counting them goes. */
const OpenPulls = z.array(z.object({ number: z.number() }));

/** Git ref components, without applying Kado's own branch naming policy. */
const GitHubBranch = z
  .string()
  .min(1)
  .refine((name) => !/[\p{Cc} ~^:?*[\]\\]|\.\.|@\{/u.test(name))
  .refine(
    (name) =>
      name !== "HEAD" &&
      !name.startsWith("-") &&
      !name.endsWith(".") &&
      name
        .split("/")
        .every(
          (part) => part && !part.startsWith(".") && !part.endsWith(".lock"),
        ),
  );

/** Fields read from GitHub repository settings before a merge or release action. */
const GitHubRepositorySettings = z.looseObject({
  default_branch: GitHubBranch,
  allow_merge_commit: z.boolean().optional(),
  allow_squash_merge: z.boolean().optional(),
  allow_rebase_merge: z.boolean().optional(),
});

/**
 * How to file cards, read with the create_issue tool in place of a cap on
 * how many a run may open.
 */
/** A login without "@" or a "[bot]" suffix, lower-cased, to compare by. */
const bareLogin = (login: string): string =>
  login
    .trim()
    .replace(/^@/, "")
    .replace(/\[bot\]$/i, "")
    .toLowerCase();

export const ISSUE_GUIDE = [
  "Before filing: put small fixes together on one issue as a numbered list.",
  "Give a finding its own issue only when it's a feature on its own or needs a design call.",
  "Search open issues first and add to one that fits (update_issue or comment) rather than filing a duplicate.",
  "Set the board column, labels and issue type the repository uses.",
].join(" ");

const str = (description: string) => ({ type: "string", description });
const strings = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});
const object = (
  properties: Record<string, unknown>,
  required: Array<string> = [],
) => ({ type: "object", properties, required });
const bool = (description: string) => ({ type: "boolean", description });
const ITEM = "an issue or PR as owner/repo#number";
const REPO = "a repository as owner/repo";
const BOARD = "the board's name, as people call it (or owner/number)";

/** A PR's link as owner/repo#number. */
export const pullRefOf = (url: string): string | undefined => {
  const match = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
  return match ? `${match[1]}/${match[2]}#${match[3]}` : undefined;
};

// REST can't change a PR's draft state; GraphQL can.
const TO_DRAFT = `mutation($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;
const TO_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;

/**
 * What Kado does when someone plainly asks: comment, open and update
 * issues, move cards, take work, and handle the work a conversation is
 * about. Each acts straight away as Kado, for a signed-in person with
 * write access, never in a check-in. Ideas Kado has on its own stay
 * proposals; Kado closes, merges or releases only when asked.
 */
export const actionTools = (deps: {
  readonly github: AssistantGitHub;
  readonly proposals: Proposals;
  readonly coordinator: Coordinator;
  readonly followUps?: GitHubFollowUps;
  readonly now?: () => Date;
  /** Start an issue's work now, as an assignment would. */
  readonly startIssue?: (args: {
    repository: string;
    number: number;
    requestedBy: string;
    images?: ReadonlyArray<FoundImage>;
    onto?: { pullNumber: number; headRef: string };
    role?: string;
    overrideDependencies?: boolean;
  }) => Promise<
    | { taskId: string }
    | { held: true }
    | { workflow: true }
    | { waitingOn: ReadonlyArray<string>; taskId: string }
  >;
  /** The images shared in a Slack conversation, for the work it asks for. */
  readonly threadImages?: (
    c: AssistantContext,
  ) => Promise<ReadonlyArray<FoundImage>>;
  /** Watches what held work waits on, and carries it on once it lands. */
  readonly waits?: Pick<DependencyWaits, "settle" | "stateOf">;
  /** Put an issue's card back in its board's ready column. */
  readonly shelve?: (contentId: string, owner: string) => Promise<void>;
  /** QA runs of merged work, when the installation has them. */
  readonly qa?: QaStarter;
  /** Logins QA runs may use; the assistant sees names and fields only. */
  readonly secrets?: SecretStore;
}): Array<Tool> => {
  const { github, proposals, coordinator } = deps;
  const now = deps.now ?? (() => new Date());

  const readRepositorySettings = async (owner: string, repo: string) => {
    const settings = GitHubRepositorySettings.safeParse(
      await github.issueRequest(owner, repo, "GET", ""),
    );

    if (!settings.success) {
      throw new Refused("GitHub returned invalid repository settings");
    }

    return settings.data;
  };

  /** Asked by a signed-in person who can write to the repository. */
  const asked = async (c: AssistantContext, ref: string) => {
    if (c.checkin || !c.login) {
      throw new Refused(
        "only a signed-in person can ask for that; propose it instead",
      );
    }
    const { owner, repo, number } = parseRef(ref);
    github.visibleOwner(c.owners, owner);
    await github.requireRole(`${owner}/${repo}`, c.login, "write");
    return { owner, repo, number };
  };

  /** A repository someone with write access asked Kado to act on. */
  const askedRepo = async (c: AssistantContext, ref: string) => {
    if (c.checkin || !c.login) {
      throw new Refused(
        "only a signed-in person can ask for that; propose it instead",
      );
    }
    const { owner, repo } = repoRef(ref);
    github.visibleOwner(c.owners, owner);
    await github.requireRole(`${owner}/${repo}`, c.login, "write");
    return { owner, repo };
  };

  /** Something to read: anyone who can read it, or a check-in. */
  const readable = async (c: AssistantContext, ref: string) => {
    const found = repoRef(ref);
    github.visibleOwner(c.owners, found.owner);
    if (!c.checkin) {
      await github.requireRole(`${found.owner}/${found.repo}`, c.login, "read");
    }
    return found;
  };

  const pullOf = async (owner: string, repo: string, number: number) =>
    (await github
      .issueRequest(owner, repo, "GET", `/pulls/${number}`)
      .catch(() => {
        throw new Refused(`${owner}/${repo}#${number} isn't a PR`);
      })) as {
      state: string;
      merged?: boolean;
      merge_commit_sha?: string | null;
      node_id?: string;
      draft?: boolean;
      head: { sha: string; ref: string; repo: { full_name: string } | null };
      base: { ref: string };
      html_url: string;
    };

  /** An issue's id, which GitHub's sub-issue calls take instead of its number. */
  const issueIdOf = async (owner: string, repo: string, number: number) =>
    (
      (await github
        .issueRequest(owner, repo, "GET", `/issues/${number}`)
        .catch(() => {
          throw new Refused(`I can't find ${owner}/${repo}#${number}`);
        })) as { id: number }
    ).id;

  /** A milestone's number from its title, or null to clear it. */
  const milestoneOf = async (owner: string, repo: string, wanted: string) => {
    if (wanted.toLowerCase() === "none") return null;
    const open = OpenMilestones.parse(
      await github.issueRequest(
        owner,
        repo,
        "GET",
        "/milestones?state=open&per_page=100",
      ),
    );
    const found = open.find(
      (m) => m.title.toLowerCase() === wanted.toLowerCase(),
    );
    if (!found) {
      throw new Refused(
        open.length
          ? `${owner}/${repo} has no open milestone "${wanted}"; it has ${open.map((m) => `"${m.title}"`).join(", ")}`
          : `${owner}/${repo} has no open milestones`,
      );
    }
    return found.number;
  };

  /** GitHub's refusal as Kado's, so the person hears why. */
  const plainly = (what: string) => (error: unknown) => {
    if (error instanceof GitHubError && error.status < 500) {
      throw new Refused(`GitHub wouldn't ${what}: ${error.message}`);
    }
    throw error;
  };

  /**
   * The PR a change was asked for on: open, in the issue's repository, and
   * not from a fork, whose branch the app can't push to.
   */
  const ontoPull = async (ref: string, owner: string, repo: string) => {
    const pull = parseRef(ref);
    if (pull.owner !== owner || pull.repo !== repo) {
      throw new Refused(
        `${ref} is in another repository; the change can only go onto a PR in ${owner}/${repo}`,
      );
    }
    const found = (await github.issueRequest(
      owner,
      repo,
      "GET",
      `/pulls/${pull.number}`,
    )) as {
      state: string;
      head: { ref: string; repo: { full_name: string } | null };
    };
    if (found.state !== "open") throw new Refused(`${ref} isn't open`);
    if (found.head.repo?.full_name !== `${owner}/${repo}`) {
      throw new Refused(`${ref} comes from a fork, so I can't push to it`);
    }
    return { pullNumber: pull.number, headRef: found.head.ref };
  };

  /** The task an issue or PR, or else this conversation, is about. */
  const taskOf = async (
    c: AssistantContext,
    ref: unknown,
  ): Promise<TaskRecord> => {
    let task: TaskRecord | undefined;
    if (typeof ref === "string" && ref.trim()) {
      const { owner, repo, number } = parseRef(ref);
      github.visibleOwner(c.owners, owner);
      const pr = await coordinator.getPullRequest(`${owner}/${repo}`, number);
      if (pr) task = await coordinator.getTask(pr.taskId);
      if (!task) {
        const issue = await github.issue(ref);
        task = await coordinator.taskForConversation(`github:${issue.node_id}`);
      }
      if (!task) throw new Refused(`Kado has no work on ${ref}`);
    } else if (c.taskId) {
      task = await coordinator.getTask(c.taskId);
    }
    if (!task) {
      throw new Refused("this conversation isn't about any of Kado's work");
    }
    return task;
  };

  /** Whoever asked for the work, or someone who can write to its repo. */
  const mayDirect = async (c: AssistantContext, task: TaskRecord) => {
    const ctx = task.source.context ?? {};
    if (c.checkin || !c.login) {
      throw new Refused("only a signed-in person can direct Kado's work");
    }
    if (ctx.requestedBy === c.login || ctx.slackUser === c.user) return;
    await github.requireRole(
      `${String(ctx.owner)}/${String(ctx.repo)}`,
      c.login,
      "write",
    );
  };

  const repoOf = (task: TaskRecord) => {
    const ctx = task.source.context ?? {};
    return `${String(ctx.owner)}/${String(ctx.repo)}`;
  };

  /** A task's PRs as owner/repo#number: its own first, then the others. */
  const pullsOf = (task: TaskRecord): Array<string> => [
    ...(task.pullRequestNumber
      ? [`${repoOf(task)}#${task.pullRequestNumber}`]
      : []),
    ...(task.workspacePullRequests ?? []).flatMap((url) => {
      const ref = pullRefOf(url);
      return ref ? [ref] : [];
    }),
  ];

  /**
   * Which of a task's PRs feedback goes to: the one named, which must be
   * the task's own, one it opened in another repository, or another PR
   * Kado opened for it; else its own PR.
   */
  const feedbackPull = async (
    task: TaskRecord,
    named: unknown,
  ): Promise<{ repository: string; number: number }> => {
    const own = pullsOf(task);
    if (typeof named !== "string" || !named.trim()) {
      if (!task.pullRequestNumber) {
        throw new Refused(
          own.length
            ? `that work's own PR isn't open; name one of its PRs as pr: ${own.join(", ")}`
            : "that work has no open PR to take feedback",
        );
      }
      return { repository: repoOf(task), number: task.pullRequestNumber };
    }
    const { owner, repo, number } = parseRef(named);
    const repository = `${owner}/${repo}`;
    const same = (ref: string) =>
      ref.toLowerCase() === named.trim().toLowerCase();
    if (own.some(same)) return { repository, number };
    const record = await coordinator.getPullRequest(repository, number);
    if (record?.taskId === task.taskId) return { repository, number };
    throw new Refused(
      `${named} isn't one of this work's PRs${own.length ? ` (${own.join(", ")})` : ""}, so I can't send it this work's feedback`,
    );
  };

  /** A QA run, as work_status shows it. */
  const qaStatus = async (task: TaskRecord) => {
    const last = await coordinator.getAssignment(task.assignmentIds.at(-1)!);
    return {
      task: task.title,
      link: task.source.link,
      state: last?.state ?? "unknown",
      ...(last?.reason ? { reason: last.reason } : {}),
      ...(last?.qaPlan?.steps.length
        ? { steps: last.qaPlan.steps.length }
        : {}),
      ...(last?.updatedAt ? { updatedAt: last.updatedAt } : {}),
    };
  };

  return [
    {
      spec: {
        name: "comment",
        description:
          "Comment on an issue or PR as Kado, when someone asks you to. Write it as a teammate would; mention people with @login.",
        inputSchema: object({ item: str(ITEM), body: str("the comment") }, [
          "item",
          "body",
        ]),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const body = textValue.parse(input.body ?? "").trim();
        if (!body) throw new Refused("say what to comment");
        const { owner, repo, number } = await asked(c, ref);
        const posted = (await github.issueRequest(
          owner,
          repo,
          "POST",
          `/issues/${number}/comments`,
          { body },
        )) as { html_url?: string };
        return { commented: ref, link: posted.html_url };
      },
    },
    {
      spec: {
        name: "create_issue",
        description: `Open an issue now, when someone asks you to, in any repository of the workspace's organizations. Follow the board's rules for labels, type and column. Name related issues or PRs in \`related\` and each gets a link back. ${ISSUE_GUIDE}`,
        inputSchema: object(
          {
            repository: str("owner/repo"),
            title: str("the issue's title"),
            body: str("what it's about, with enough context to act on"),
            labels: strings("labels"),
            type: str("issue type"),
            assignees: strings("GitHub logins"),
            related: strings("owner/repo#number of related issues or PRs"),
            board: str(BOARD),
            column: str("the board column to put it in"),
            sprint: { type: "string", enum: ["current", "next", "none"] },
            start: bool(
              "false when the person says not to start it: an issue assigned to Kado is otherwise started, or queued until its card is ready, outside Slack",
            ),
          },
          ["repository", "title"],
        ),
      },
      run: async (input, c) => {
        let link: string | undefined;
        const done = await proposals.act("issue", input, {
          ...c,
          progress: (url) => {
            link = url;
            c.progress?.(url);
          },
        });
        // The assignment's webhook comes from Kado itself and is ignored,
        // so an issue handed to Kado is started here. Slack conversations
        // follow with start_work, which also tells the thread.
        const ref =
          link && /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(link);
        const assignees = (input.assignees as Array<unknown> | undefined) ?? [];
        const taking = assignees.some(
          (a) => bareLogin(String(a)) === bareLogin(github.kadoLogin),
        );
        if (
          !ref ||
          !taking ||
          input.start === false ||
          !deps.startIssue ||
          (c.surface ?? "slack") === "slack"
        ) {
          return { done };
        }
        // Starting is a signed-in person's ask; without one, leave it be.
        if (!c.login) {
          return {
            done,
            started:
              "Opened, but not started: nobody signed in asked for it. Use start_work.",
          };
        }
        try {
          const started = await deps.startIssue({
            repository: ref[1],
            number: Number(ref[2]),
            requestedBy: c.login,
          });
          return {
            done,
            started:
              "waitingOn" in started
                ? `Still waiting on ${started.waitingOn.join(", ")} to land.`
                : "held" in started
                  ? "Not ready to start yet: Kado said on the issue why, and starts once its card is in a ready column."
                  : "Kado is on it.",
          };
        } catch (error) {
          return {
            done,
            started: `Opened, but starting it failed (${error instanceof Error ? error.message : String(error)}); use start_work.`,
          };
        }
      },
    },
    {
      spec: {
        name: "update_issue",
        description:
          "Change an issue or PR when someone asks: its title or description, labels, assignees, milestone, parent issue and sub-issues, closing or reopening it, marking it a duplicate of another, or linking related ones. For a PR, also draft or ready for review, and its base branch. Close or reopen only when a person asks for that. A new description replaces the whole old one, so keep what should stay.",
        inputSchema: object(
          {
            item: str(ITEM),
            title: str("the new title"),
            body: str("the new description, in full"),
            milestone: str('an open milestone\'s title, or "none" to clear it'),
            parent: str(
              `${ITEM}: makes this a sub-issue of that issue, or "none" to unlink it from its parent`,
            ),
            add_sub_issues: strings(
              `${ITEM} each: made sub-issues of this one`,
            ),
            remove_sub_issues: strings(
              `${ITEM} each: no longer sub-issues of this one`,
            ),
            draft: bool(
              "PRs only: true turns it back into a draft, false marks it ready for review",
            ),
            base: str("PRs only: the branch it should merge into"),
            add_labels: strings("labels to add"),
            remove_labels: strings("labels to remove"),
            add_assignees: strings("GitHub logins to assign"),
            remove_assignees: strings("GitHub logins to unassign"),
            state: str(
              '"closed" or "open", only when a person asks; a check-in closes done work with pm_close_done instead',
            ),
            reason: str(
              'why it closed: "completed" (the default) or "not_planned"',
            ),
            duplicate_of: str(
              `${ITEM}: comments and closes this as its duplicate`,
            ),
            related: strings(`${ITEM} each: linked from this one in a comment`),
          },
          ["item"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const { owner, repo, number } = await asked(c, ref);
        const list = (k: string) =>
          ((input[k] as Array<unknown> | undefined) ?? []).map(String);
        const call = (method: string, path: string, body?: unknown) =>
          github.issueRequest(owner, repo, method, path, body);
        const text = (k: string) =>
          typeof input[k] === "string" && input[k] !== ""
            ? String(input[k])
            : undefined;

        // Everything that can refuse is checked before anything changes.
        const draft =
          typeof input.draft === "boolean" ? input.draft : undefined;
        const base = text("base");
        const pull =
          draft !== undefined || base
            ? await pullOf(owner, repo, number)
            : undefined;
        if (pull && pull.state !== "open") {
          throw new Refused(`${ref} is closed; reopen it first`);
        }
        const milestone =
          text("milestone") === undefined
            ? undefined
            : await milestoneOf(owner, repo, text("milestone")!);
        const parent = text("parent");
        const parentRef =
          parent && parent.toLowerCase() !== "none"
            ? await asked(c, parent)
            : undefined;
        const children = await Promise.all(
          [...list("add_sub_issues"), ...list("remove_sub_issues")].map((r) =>
            asked(c, r),
          ),
        );
        const added = children.slice(0, list("add_sub_issues").length);
        const removed = children.slice(list("add_sub_issues").length);

        if (list("add_labels").length) {
          await call("POST", `/issues/${number}/labels`, {
            labels: list("add_labels"),
          });
        }
        for (const label of list("remove_labels")) {
          await call(
            "DELETE",
            `/issues/${number}/labels/${encodeURIComponent(label)}`,
          ).catch(() => undefined);
        }
        if (list("add_assignees").length) {
          await call("POST", `/issues/${number}/assignees`, {
            assignees: list("add_assignees"),
          });
        }
        if (list("remove_assignees").length) {
          await call("DELETE", `/issues/${number}/assignees`, {
            assignees: list("remove_assignees"),
          });
        }
        // Same repository: GitHub reads "#12" and marks the duplicate.
        const short = (other: string) => {
          const o = parseRef(other);
          return o.owner === owner && o.repo === repo ? `#${o.number}` : other;
        };
        const notes = [
          ...(input.duplicate_of
            ? [`Duplicate of ${short(textValue.parse(input.duplicate_of))}`]
            : []),
          ...list("related").map((r) => `Related to ${short(r)}`),
        ];
        if (notes.length) {
          await call("POST", `/issues/${number}/comments`, {
            body: notes.join("\n"),
          });
        }
        // Sub-issue links: GitHub keys them by issue id on the parent.
        if (parentRef) {
          await github
            .issueRequest(
              parentRef.owner,
              parentRef.repo,
              "POST",
              `/issues/${parentRef.number}/sub_issues`,
              {
                sub_issue_id: await issueIdOf(owner, repo, number),
                replace_parent: true,
              },
            )
            .catch(plainly(`make ${ref} a sub-issue of ${parent}`));
        } else if (parent) {
          const current = (await call("GET", `/issues/${number}/parent`).catch(
            () => undefined,
          )) as { number: number; repository_url: string } | undefined;
          if (current) {
            const [po, pr] = current.repository_url.split("/").slice(-2);
            await github
              .issueRequest(
                po,
                pr,
                "DELETE",
                `/issues/${current.number}/sub_issue`,
                {
                  sub_issue_id: await issueIdOf(owner, repo, number),
                },
              )
              .catch(plainly(`unlink ${ref} from its parent`));
          }
        }
        for (const child of added) {
          const childRef = `${child.owner}/${child.repo}#${child.number}`;
          await call("POST", `/issues/${number}/sub_issues`, {
            sub_issue_id: await issueIdOf(
              child.owner,
              child.repo,
              child.number,
            ),
          }).catch(plainly(`make ${childRef} a sub-issue of ${ref}`));
        }
        for (const child of removed) {
          const childRef = `${child.owner}/${child.repo}#${child.number}`;
          await call("DELETE", `/issues/${number}/sub_issue`, {
            sub_issue_id: await issueIdOf(
              child.owner,
              child.repo,
              child.number,
            ),
          }).catch(plainly(`unlink ${childRef} from ${ref}`));
        }

        // A PR's base and draft state.
        if (pull && base && base !== pull.base.ref) {
          await call("PATCH", `/pulls/${number}`, { base }).catch(
            plainly(`change ${ref}'s base to ${base}`),
          );
        }
        if (pull && draft !== undefined && draft !== Boolean(pull.draft)) {
          await github
            .ownerGraphql(owner, draft ? TO_DRAFT : TO_READY, {
              id: pull.node_id,
            })
            .catch((error: unknown) => {
              throw new Refused(
                `GitHub wouldn't mark ${ref} ${draft ? "as a draft" : "ready for review"}: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }

        const state = input.duplicate_of ? "closed" : input.state;
        const closing = state === "closed" || state === "open";
        const edits = {
          ...(text("title") ? { title: text("title") } : {}),
          ...(typeof input.body === "string" ? { body: input.body } : {}),
          ...(milestone !== undefined ? { milestone } : {}),
        };
        if (closing || Object.keys(edits).length) {
          await call("PATCH", `/issues/${number}`, {
            ...edits,
            ...(closing ? { state } : {}),
            ...(state === "closed"
              ? {
                  state_reason:
                    input.duplicate_of || input.reason === "not_planned"
                      ? "not_planned"
                      : "completed",
                }
              : {}),
          }).catch(
            plainly(
              Object.keys(edits).length
                ? `edit ${ref}`
                : `${state === "closed" ? "close" : "reopen"} ${ref}`,
            ),
          );
        }
        return {
          updated: ref,
          ...(closing ? { state } : {}),
        };
      },
    },
    {
      spec: {
        name: "move_card",
        description:
          "Move an issue's card on a board, or change its sprint, when someone asks. Adds the card if it isn't on the board.",
        inputSchema: object(
          {
            board: str(BOARD),
            item: str(ITEM),
            column: str("the column to move it to"),
            sprint: { type: "string", enum: ["current", "next", "none"] },
          },
          ["board", "item"],
        ),
      },
      run: async (input, c) => ({
        done: await proposals.act(
          "card_changes",
          {
            board: input.board,
            changes: [
              {
                issue: input.item,
                ...(input.column ? { column: input.column } : {}),
                ...(input.sprint ? { sprint: input.sprint } : {}),
              },
            ],
          },
          c,
        ),
      }),
    },
    {
      spec: {
        name: "start_work",
        description:
          "Take an issue: assigns you, and the work starts the usual way. If the card isn't in a column where work may start, you say so on the issue and wait; offer to move it with move_card. When the person asked for the change on an open PR in the same repository, pass it as pull_request: the change is pushed onto that PR's branch, or, if the branch won't take it, opened as a PR into that branch.",
        inputSchema: object(
          {
            item: str("owner/repo#number"),
            pull_request: str(
              "owner/repo#number of an open PR to push the change onto, only when the person asked for that",
            ),
            role: str(
              "the role to work it in, such as jr-engineer, sr-engineer or one of the organization's own, only when the person asked for one",
            ),
            override_dependencies: bool(
              "set true only when the person explicitly asked to proceed without waiting for open dependencies to land",
            ),
          },
          ["item"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const { owner, repo, number } = await asked(c, ref);
        const issue = await github.issue(ref);
        if (issue.state !== "open") {
          throw new Refused(`${ref} is closed; reopen it first`);
        }
        const onto = input.pull_request
          ? await ontoPull(textValue.parse(input.pull_request), owner, repo)
          : undefined;
        const open = await coordinator.openTask(`github:${issue.node_id}`);
        if (open) {
          return { already: `Kado is already working on ${ref}` };
        }
        const overrideDependencies = input.override_dependencies === true;
        const existingWait = issue.node_id
          ? await coordinator.taskForConversation(`github:${issue.node_id}`)
          : undefined;
        if (
          existingWait?.waiting?.on?.length &&
          !overrideDependencies &&
          !deps.startIssue
        ) {
          return {
            waitingOn: existingWait.waiting.on,
            next: `${ref} is still waiting on ${existingWait.waiting.on.join(", ")} to land. Ask the person whether to wait or explicitly override the dependency wait (pass override_dependencies: true only if they confirm).`,
          };
        }
        const covered = await github.coveringPull(owner, repo, number);
        if (covered) {
          await github.issueRequest(
            owner,
            repo,
            "POST",
            `/issues/${number}/comments`,
            {
              body: `Not starting: ${covered.url} (${covered.title}) is already open and covers this change.`,
            },
          );
          return {
            already: `${covered.ref} is an open PR for the same change, so I linked it on ${ref} and didn't start a second`,
          };
        }
        // Avoid toggling GitHub assignees if the task is already waiting on
        // open dependencies and the caller did not ask to override.
        if (!existingWait?.waiting?.on?.length || overrideDependencies) {
          // Unassign first when Kado already is, so GitHub sends "assigned".
          await github
            .issueRequest(
              owner,
              repo,
              "DELETE",
              `/issues/${number}/assignees`,
              {
                assignees: [github.kadoLogin],
              },
            )
            .catch(() => undefined);
          await github.issueRequest(
            owner,
            repo,
            "POST",
            `/issues/${number}/assignees`,
            { assignees: [github.kadoLogin] },
          );
        }
        // This conversation hears how it goes.
        if (c.threadTs !== "dm" && (c.surface ?? "slack") === "slack") {
          await coordinator.watchIssue(issue.node_id, {
            team: c.team,
            channel: c.channel,
            threadTs: c.threadTs,
          });
        }
        if (!deps.startIssue) {
          return {
            assigned: ref,
            next: "Work starts within a minute if the card is in a ready column; otherwise Kado says on the issue why it's waiting.",
          };
        }
        // The assignment's webhook comes from Kado itself, so the work is
        // started here, with whatever images this conversation shared.
        const images =
          (c.surface ?? "slack") === "slack" && deps.threadImages
            ? await deps.threadImages(c).catch(() => [])
            : [];
        const started = await deps.startIssue({
          repository: `${owner}/${repo}`,
          number,
          requestedBy: c.login!,
          ...(images.length ? { images } : {}),
          ...(onto ? { onto } : {}),
          ...(overrideDependencies ? { overrideDependencies: true } : {}),
          // The role asked for, else the one the router picked for this work.
          ...(input.role || c.work?.role
            ? {
                role: textValue
                  .parse(input.role || c.work!.role)
                  .trim()
                  .toLowerCase(),
              }
            : {}),
        });
        if ("waitingOn" in started) {
          return {
            waitingOn: started.waitingOn,
            next: `${ref} is still waiting on ${started.waitingOn.join(", ")} to land. Ask the person whether to wait or explicitly override the dependency wait (pass override_dependencies: true only if they confirm).`,
          };
        }
        // Replies in this thread now reach the work: answers, status,
        // feedback and cancel. A DM stays a conversation of its own.
        if (
          "taskId" in started &&
          (c.surface ?? "slack") === "slack" &&
          c.threadTs !== "dm"
        ) {
          await coordinator.putConversation(conversationOf(c), started.taskId);
        }
        if ("workflow" in started) {
          return {
            started: ref,
            next: "A workflow the board binds runs it; the result and the request for review come as comments on the issue.",
          };
        }
        return "held" in started
          ? {
              assigned: ref,
              waiting:
                "It can't start yet: its column, the board's rules, or a full working column (two cards for each worker). Kado said on the issue which. If it's the column, offer to move it with move_card.",
            }
          : {
              started: ref,
              next: "Kado is working on it; its status comment on the issue and this conversation follow along.",
            };
      },
    },
    {
      spec: {
        name: "review",
        description:
          "Review a PR when someone asks: Kado reads it on a machine and posts a review on GitHub with inline comments. Reviews are comments only; Kado never approves or blocks a PR. This thread hears when it's posted.",
        inputSchema: object({ pull: str("owner/repo#number of the PR") }, [
          "pull",
        ]),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        if (c.checkin || !c.login) {
          throw new Refused("only a signed-in person can ask for a review");
        }
        const { owner, repo, number } = parseRef(ref);
        github.visibleOwner(c.owners, owner);
        await github.requireRole(`${owner}/${repo}`, c.login, "read");
        const task = await reviewTask({
          get: async <T>(path: string) =>
            (await github.issueRequest(owner, repo, "GET", path)) as T,
          installationId: await github.installationFor(owner),
          owner,
          repo,
          number,
          requestedBy: c.login,
          deliveryId: newId("rvw"),
          attachments: await coordinator.keepImages(
            await github.images(`${owner}/${repo}`, number),
          ),
          ...(c.threadTs !== "dm"
            ? {
                thread: {
                  team: c.team,
                  channel: c.channel,
                  threadTs: c.threadTs,
                },
              }
            : {}),
        });
        await coordinator.createTask(task);
        return {
          reviewing: ref,
          next: "A machine reviews it now; the review is posted on GitHub and this thread hears when.",
        };
      },
    },
    ...(deps.qa
      ? [
          {
            spec: {
              name: "qa",
              description:
                "Test an issue's merged work, or a PR, when someone asks: Kado finds where it's deployed (or runs it when the repository says how), walks its acceptance criteria in a browser, and posts a report with screenshots on the issue and in this thread. When the person gives steps (a numbered list, or a sequence of things to check), pass them as `steps`, verbatim and in order, and what they said about how to test (the workspace or account to use, data rules such as retrying an empty search before calling it blocked) as `notes`: the run does exactly those steps through the app and reports on each. Never post the steps as a comment instead. It never moves the card or closes the issue; people verify.",
              inputSchema: object(
                {
                  item: str("owner/repo#number of the issue or PR"),
                  steps: strings(
                    "the person's steps, one per item, in their order and their words (optional)",
                  ),
                  notes: str(
                    "how to test, in their words: the workspace, accounts or data to use and rules to follow (optional)",
                  ),
                },
                ["item"],
              ),
            },
            run: async (
              input: Record<string, unknown>,
              c: AssistantContext,
            ) => {
              const ref = String(input.item);
              if (c.checkin || !c.login) {
                throw new Refused("only a signed-in person can ask for QA");
              }
              const { owner, repo, number } = parseRef(ref);
              github.visibleOwner(c.owners, owner);
              await github.requireRole(`${owner}/${repo}`, c.login, "read");
              const steps = (Array.isArray(input.steps) ? input.steps : [])
                .map((s) => String(s ?? "").trim())
                .filter(Boolean)
                .slice(0, MAX_QA_STEPS)
                .map((s) => s.slice(0, 2_000));
              const notes =
                typeof input.notes === "string"
                  ? input.notes.trim().slice(0, 5_000)
                  : "";
              const task = await deps.qa!.task({
                owner,
                repo,
                number,
                requestedBy: c.login,
                deliveryId: newId("qa"),
                ...(steps.length || notes
                  ? { plan: { steps, ...(notes ? { notes } : {}) } }
                  : {}),
                attachments: await coordinator.keepImages(
                  await github.images(`${owner}/${repo}`, number),
                ),
                ...(c.threadTs !== "dm" && (c.surface ?? "slack") === "slack"
                  ? {
                      thread: {
                        team: c.team,
                        channel: c.channel,
                        threadTs: c.threadTs,
                      },
                    }
                  : {}),
              });
              const created = await coordinator.createTask(task);
              // This thread finds the run: work_status and later turns here.
              // A thread already about other work keeps pointing at it.
              if (c.threadTs !== "dm" && (c.surface ?? "slack") === "slack") {
                const conversation = conversationOf(c);
                await coordinator.putConversation(
                  qaConversation(conversation),
                  created.taskId,
                );
                if (!c.taskId) {
                  await coordinator.putConversation(
                    conversation,
                    created.taskId,
                  );
                }
              }
              return {
                testing: ref,
                ...(steps.length ? { steps: steps.length } : {}),
                next: `A machine tests it now${steps.length ? `, running the ${steps.length} steps given and reporting on each` : ""}; the report goes on the issue and is posted in this thread automatically when it finishes. People decide whether it passed.`,
              };
            },
          },
        ]
      : []),
    ...(deps.secrets
      ? [
          {
            spec: {
              name: "list_secrets",
              description:
                "The logins an organization's QA runs may use: names, what each is for, and field names. Never values. People add one privately with the Add login button on a QA report or `kado secret set`, never in chat.",
              inputSchema: object({ org: str("GitHub organization") }, ["org"]),
            },
            run: async (
              input: Record<string, unknown>,
              c: AssistantContext,
            ) => {
              const org = String(input.org);
              github.visibleOwner(c.owners, org);
              return {
                secrets: (await deps.secrets!.list(org)).map((s) => ({
                  name: s.name,
                  description: s.description,
                  fields: s.fields,
                  updatedAt: s.updatedAt,
                })),
              };
            },
          },
        ]
      : []),
    {
      spec: {
        name: "work_status",
        description:
          "Where Kado's work stands on an issue or PR, or on what this conversation is about: the run, each of its PRs with its base branch and state (open, draft, merged or closed), a question waiting for an answer, feedback queued, and the newest QA run of it or started from this thread.",
        inputSchema: object({ item: str(`${ITEM} (optional)`) }),
      },
      run: async (input, c) => {
        const named = typeof input.item === "string" && input.item.trim();
        // The newest QA run of the item, or the one started in this thread.
        let qa: TaskRecord | undefined;
        if (named) {
          const { owner } = parseRef(named);
          github.visibleOwner(c.owners, owner);
          const node = await github
            .issue(named)
            .then((i) => i.node_id)
            .catch(() => undefined);
          qa = node
            ? await coordinator.taskForConversation(
                qaConversation(`github:${node}`),
              )
            : undefined;
        } else if ((c.surface ?? "slack") === "slack" && c.threadTs !== "dm") {
          qa = await coordinator.taskForConversation(
            qaConversation(conversationOf(c)),
          );
        }
        let task: TaskRecord | undefined;
        try {
          task = await taskOf(c, input.item);
        } catch (error) {
          // No other work there: the QA run is what there is.
          if (!qa) throw error;
        }
        if (!task || task.taskId === qa?.taskId) {
          // Only a QA run: that's the work here.
          return { qa: await qaStatus(qa!) };
        }
        const active = await coordinator.activeAssignment(task);
        const last = await coordinator.getAssignment(
          task.assignmentIds.at(-1)!,
        );
        const repository = repoOf(task);
        const pr = task.pullRequestNumber
          ? await coordinator.getPullRequest(repository, task.pullRequestNumber)
          : undefined;
        // Each PR's base and state: one read apiece, a few at most.
        const prs = await Promise.all(
          pullsOf(task)
            .slice(0, 6)
            .map(async (ref) => {
              const { owner, repo, number } = parseRef(ref);
              const found = await pullOf(owner, repo, number).catch(
                () => undefined,
              );
              return found
                ? {
                    pr: ref,
                    link: found.html_url,
                    base: found.base.ref,
                    state: found.merged
                      ? "merged"
                      : found.state === "open" && found.draft
                        ? "draft"
                        : found.state,
                  }
                : { pr: ref, state: "couldn't be read" };
            }),
        );
        return {
          task: task.title,
          link: task.source.link,
          run: last
            ? {
                state: last.state,
                ...(last.reason ? { reason: last.reason } : {}),
                updatedAt: last.updatedAt,
              }
            : "none",
          running: Boolean(active),
          ...(task.waiting ? { waitingFor: task.waiting.question } : {}),
          ...(task.waiting?.on?.length ? { waitingOn: task.waiting.on } : {}),
          ...(active?.question && active.state === "waiting_for_input"
            ? { waitingFor: active.question }
            : {}),
          ...(task.pullRequestUrl ? { pr: task.pullRequestUrl } : {}),
          ...(task.workspacePullRequests?.length
            ? { otherRepositoryPrs: task.workspacePullRequests }
            : {}),
          ...(prs.length ? { prs } : {}),
          ...(pr?.followUp
            ? {
                feedbackQueued: pr.followUp.pending.length,
                followUpRunning: Boolean(pr.followUp.assignmentId),
                ...(pr.followUp.paused ? { leftToPeople: true } : {}),
              }
            : {}),
          ...(qa ? { qa: await qaStatus(qa) } : {}),
        };
      },
    },
    {
      spec: {
        name: "answer_question",
        description:
          "Pass someone's answer to the question Kado's work is waiting on. Only when the message really answers it.",
        inputSchema: object(
          { answer: str("the answer, in their words"), item: str(ITEM) },
          ["answer"],
        ),
      },
      run: async (input, c) => {
        const task = await taskOf(c, input.item);
        await mayDirect(c, task);
        const how = await coordinator.answer(
          task.taskId,
          String(input.answer),
          c.login,
        );
        if (!how) throw new Refused("that work isn't waiting on a question");
        return { answered: true, how };
      },
    },
    {
      spec: {
        name: "send_feedback",
        description:
          "Give Kado's open PR feedback to act on: a change to make or a question to answer. It runs a couple of minutes later on the PR's branch, in that PR's repository, and replies on the PR. Work can have PRs in several repositories (work_status lists them): to send feedback to one other than the work's own PR, pass it as pr.",
        inputSchema: object(
          {
            feedback: str("what to change or answer"),
            item: str(ITEM),
            pr: str(
              "owner/repo#number of the PR the feedback is for, when it isn't the work's own PR, such as one it opened in another repository (optional)",
            ),
          },
          ["feedback"],
        ),
      },
      run: async (input, c) => {
        const task = await taskOf(c, input.item);
        await mayDirect(c, task);
        if (!deps.followUps) {
          throw new Refused("that work has no open PR to take feedback");
        }
        // The PR named, else the item when it's one of the work's PRs.
        const named =
          typeof input.pr === "string" && input.pr.trim()
            ? input.pr
            : typeof input.item === "string" &&
                pullsOf(task).some(
                  (p) =>
                    p.toLowerCase() === String(input.item).trim().toLowerCase(),
                )
              ? input.item
              : undefined;
        const { repository, number } = await feedbackPull(task, named);
        github.visibleOwner(c.owners, repository.split("/")[0]);
        const kept = await deps.followUps.onFeedback(
          repository,
          number,
          await github.installationFor(repository.split("/")[0]),
          {
            id: `chat:${c.team}:${c.threadTs}:${now().getTime()}`,
            kind: "comment",
            author: c.login!,
            body: String(input.feedback),
            at: now().toISOString(),
          },
        );
        if (!kept) {
          throw new Refused(
            `${repository}#${number} isn't taking feedback now`,
          );
        }
        return {
          queued: `${repository}#${number}`,
          next: "It runs on that PR's branch; its reply goes on the PR.",
        };
      },
    },
    {
      spec: {
        name: "cancel_work",
        description:
          "Stop Kado's running work on an issue or PR, or on what this conversation is about. Only when someone asks to stop it.",
        inputSchema: object({ item: str(`${ITEM} (optional)`) }),
      },
      run: async (input, c) => {
        const task = await taskOf(c, input.item);
        await mayDirect(c, task);
        const active = await coordinator.activeAssignment(task);
        if (!active) throw new Refused("nothing is running there");
        await coordinator.requestCancel(active.assignmentId);
        return { canceling: task.title };
      },
    },
    {
      spec: {
        name: "wait_for",
        description:
          "Hold Kado's work on an issue until other issues or PRs land, when someone asks. Kado watches them and carries on by itself once they've all merged or closed as done; if one closes without landing, it asks on the issue. The card goes back to the board's ready column meanwhile. Whenever you'd say you'll wait for something, do it with this; never promise it in words.",
        inputSchema: object(
          {
            item: str("the issue to hold, as owner/repo#number"),
            on: strings(
              "the issues or PRs to wait for, as owner/repo#number (#number for the same repository)",
            ),
            then: str(
              "what to do once they've landed, in the person's words (optional)",
            ),
          },
          ["item", "on"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const { owner, repo } = await asked(c, ref);
        const on = waitRefsOf(
          `Waiting on: ${(Array.isArray(input.on) ? input.on : [input.on]).map(String).join(", ")}`,
          `${owner}/${repo}`,
        ).filter((r) => r !== ref.toLowerCase());
        if (!on.length) {
          throw new Refused(
            "name the issues or PRs to wait for, as owner/repo#number",
          );
        }
        if (!deps.waits) throw new Refused("I can't watch GitHub from here");
        const issue = await github.issue(ref);
        if (issue.state !== "open") {
          throw new Refused(`${ref} is closed; reopen it first`);
        }
        const task = await coordinator.taskForConversation(
          `github:${issue.node_id}`,
        );
        if (!task) {
          throw new Refused(
            `I haven't worked on ${ref} yet; start it with start_work, and the run waits by itself if it has to`,
          );
        }
        if (await coordinator.activeAssignment(task)) {
          throw new Refused(
            `I'm working on ${ref} right now; ask again once this run finishes`,
          );
        }
        // A wait nothing would ever end is a promise Kado can't keep.
        const unseen: Array<string> = [];
        for (const r of on) {
          if ((await deps.waits.stateOf(r)) === "unknown") unseen.push(r);
        }
        if (unseen.length) {
          throw new Refused(
            `I can't see ${listed(unseen)}, so I wouldn't notice when ${unseen.length === 1 ? "it lands" : "they land"}. Check the reference, or ask me again once ${unseen.length === 1 ? "it has" : "they have"}`,
          );
        }
        const then = typeof input.then === "string" ? input.then.trim() : "";
        // Work saved for an earlier question carries on from there; what
        // it waited on before, and whether that landed, doesn't.
        const { landed: _landed, ...kept } = task.waiting ?? {
          assignmentId: task.assignmentIds.at(-1)!,
          hasSession: false,
        };
        await coordinator.setTaskWaiting(task.taskId, {
          ...kept,
          question: `I'm waiting on ${listed(on)} to land.${then ? ` Then: ${then}` : ""}`,
          on,
        });
        for (const r of on) await coordinator.putWaitOn(r, task.taskId);
        await deps.shelve?.(issue.node_id, owner);
        // Everything may have landed already.
        const how = await deps.waits.settle(task.taskId, on);
        if (how === "resumed") {
          return {
            landed: on,
            next: `They've already landed, so the work on ${ref} carries on now.`,
          };
        }
        if (how === "asked") {
          return {
            notWaiting: on,
            next: `Something it waits on closed without landing, so nothing is watching now. I asked on ${ref} whether to go ahead without it; a reply there carries on.`,
          };
        }
        return {
          waiting: on,
          item: ref,
          next: `The work on ${ref} carries on by itself once ${on.length === 1 ? "it lands" : "they've all landed"}; its card is back in the ready column meanwhile. A reply on the issue before then answers it as usual.`,
        };
      },
    },
    {
      spec: {
        name: "merge",
        description:
          "Merge a PR when a person plainly asks you to. Only a PR GitHub says is ready (checks and required reviews passed, no conflicts, up to date, not a draft); otherwise it says what's in the way. Never overrides branch protection, and never on your own initiative.",
        inputSchema: object({ pull: str("owner/repo#number of the PR") }, [
          "pull",
        ]),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        const { owner, repo, number } = await asked(c, ref);
        const pull = (await github
          .issueRequest(owner, repo, "GET", `/pulls/${number}`)
          .catch(() => {
            throw new Refused(`${ref} isn't a PR`);
          })) as {
          state: string;
          merged?: boolean;
          draft?: boolean;
          mergeable_state?: string;
          head: { sha: string };
          base: { ref: string };
          html_url: string;
        };
        if (pull.merged) return { already: `${ref} is already merged` };
        if (pull.state !== "open") throw new Refused(`${ref} is closed`);
        if (pull.draft) {
          throw new Refused(`${ref} is a draft; mark it ready first`);
        }
        const blocked = MERGE_BLOCKS[pull.mergeable_state ?? "unknown"];
        if (blocked) {
          throw new Refused(`${ref} can't be merged yet: ${blocked}`);
        }
        // The repository's own merge style, in GitHub's order of preference.
        const settings = await readRepositorySettings(owner, repo);

        const method =
          settings.allow_merge_commit !== false
            ? "merge"
            : settings.allow_squash_merge !== false
              ? "squash"
              : "rebase";
        try {
          // Only the head GitHub checked: a newer push waits for its checks.
          const merged = (await github.issueRequest(
            owner,
            repo,
            "PUT",
            `/pulls/${number}/merge`,
            { sha: pull.head.sha, merge_method: method },
          )) as { sha?: string };
          return {
            merged: ref,
            into: pull.base.ref,
            sha: merged.sha,
            link: pull.html_url,
          };
        } catch (error) {
          if (error instanceof GitHubError && error.status < 500) {
            throw new Refused(`GitHub wouldn't merge ${ref}: ${error.message}`);
          }
          throw error;
        }
      },
    },
    {
      spec: {
        name: "update_branch",
        description:
          "Bring a PR's branch up to date with its base, when someone asks or when merge says it's behind. Fails if they conflict; then the PR needs the conflicts resolved.",
        inputSchema: object({ pull: str("owner/repo#number of the PR") }, [
          "pull",
        ]),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        const { owner, repo, number } = await asked(c, ref);
        const pull = await pullOf(owner, repo, number);
        if (pull.state !== "open") throw new Refused(`${ref} isn't open`);
        await github
          .issueRequest(owner, repo, "PUT", `/pulls/${number}/update-branch`, {
            expected_head_sha: pull.head.sha,
          })
          .catch(plainly(`update ${ref}'s branch`));
        return { updating: ref, from: pull.base.ref, link: pull.html_url };
      },
    },
    {
      spec: {
        name: "rerun_checks",
        description:
          "Rerun the failed GitHub Actions jobs on a PR's latest commit, when someone asks (a flaky test, a timeout). Checks from other services rerun from their own pages.",
        inputSchema: object({ pull: str("owner/repo#number of the PR") }, [
          "pull",
        ]),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        const { owner, repo, number } = await asked(c, ref);
        const pull = await pullOf(owner, repo, number);
        const { workflow_runs: runs = [] } = (await github.issueRequest(
          owner,
          repo,
          "GET",
          `/actions/runs?head_sha=${pull.head.sha}&per_page=50`,
        )) as {
          workflow_runs?: Array<{
            id: number;
            name: string;
            conclusion: string | null;
          }>;
        };
        const failed = runs.filter((r) =>
          ["failure", "cancelled", "timed_out", "startup_failure"].includes(
            r.conclusion ?? "",
          ),
        );
        if (!failed.length) {
          throw new Refused(
            `no failed GitHub Actions runs on ${ref}'s latest commit`,
          );
        }
        for (const run of failed) {
          await github
            .issueRequest(
              owner,
              repo,
              "POST",
              `/actions/runs/${run.id}/rerun-failed-jobs`,
            )
            .catch(plainly(`rerun ${run.name}`));
        }
        return { rerunning: failed.map((r) => r.name), link: pull.html_url };
      },
    },
    {
      spec: {
        name: "close_pr",
        description:
          "Close a PR when someone asks, optionally deleting its branch. With delete_branch on a merged or closed PR, just deletes the branch. Never a fork's branch or the base branch.",
        inputSchema: object(
          {
            pull: str("owner/repo#number of the PR"),
            delete_branch: bool("also delete its branch"),
          },
          ["pull"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        const { owner, repo, number } = await asked(c, ref);
        const pull = await pullOf(owner, repo, number);
        // Whether the branch may go, settled before anything changes, so a
        // refusal never hides a close that already happened.
        const branch = pull.head.ref;
        if (input.delete_branch) {
          const settings = await readRepositorySettings(owner, repo);

          if (pull.head.repo?.full_name !== `${owner}/${repo}`) {
            throw new Refused(
              `${ref}'s branch is in a fork, so I can't delete it`,
            );
          }
          if (branch === settings.default_branch) {
            throw new Refused(
              `${branch} is the default branch; I won't delete it`,
            );
          }
          // Another open PR still building on it keeps it.
          const others = OpenPulls.parse(
            await github.issueRequest(
              owner,
              repo,
              "GET",
              `/pulls?state=open&base=${encodeURIComponent(branch)}`,
            ),
          );
          if (others.length) {
            throw new Refused(
              `${others.length} open PR${others.length === 1 ? " targets" : "s target"} ${branch}, so I left it`,
            );
          }
        }
        const closed = pull.state === "open";
        if (closed) {
          await github
            .issueRequest(owner, repo, "PATCH", `/pulls/${number}`, {
              state: "closed",
            })
            .catch(plainly(`close ${ref}`));
        }
        let deleted: string | undefined;
        let kept: string | undefined;
        if (input.delete_branch) {
          try {
            await github.issueRequest(
              owner,
              repo,
              "DELETE",
              `/git/refs/heads/${encodeURIComponent(branch)}`,
            );
            deleted = branch;
          } catch (error) {
            // The close stands; say why the branch is still there.
            if (!(error instanceof GitHubError) || error.status >= 500) {
              if (!closed) throw error;
            }
            kept = `GitHub wouldn't delete ${branch}: ${error instanceof Error ? error.message : String(error)}`;
            if (!closed) throw new Refused(kept);
          }
        }
        if (!closed && !deleted) {
          return {
            already: `${ref} is already ${pull.merged ? "merged" : "closed"}`,
          };
        }
        return {
          ...(closed ? { closed: ref } : {}),
          ...(deleted ? { deleted_branch: deleted } : {}),
          ...(kept ? { branch_kept: kept } : {}),
        };
      },
    },
    {
      spec: {
        name: "ci_logs",
        description:
          "Why a PR's checks failed: each failing check on its latest commit, with the important lines of its log for GitHub Actions jobs, or the check's own summary and link otherwise. Read-only.",
        inputSchema: object({ pull: str("owner/repo#number of the PR") }, [
          "pull",
        ]),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        const { owner, repo, number } = await readable(c, ref);
        if (!number) throw new Refused(`${ref} isn't a PR like owner/repo#12`);
        const pull = await pullOf(owner, repo, number);
        const get = <T>(path: string): Promise<T> =>
          github.issueRequest<T>(owner, repo, "GET", path);
        const { check_runs: runs = [] } = await get<{
          check_runs?: Array<{
            id: number;
            name: string;
            conclusion: string | null;
            html_url?: string;
            details_url?: string;
            app?: { slug?: string };
            output?: { title?: string | null; summary?: string | null };
          }>;
        }>(`/commits/${pull.head.sha}/check-runs?per_page=100`);
        const { statuses = [] } = await get<{
          statuses?: Array<{
            context: string;
            state: string;
            description?: string | null;
            target_url?: string | null;
          }>;
        }>(`/commits/${pull.head.sha}/status`);
        const failing = runs.filter((r) =>
          ["failure", "timed_out", "cancelled", "action_required"].includes(
            r.conclusion ?? "",
          ),
        );
        const checks = [];
        for (const run of failing.slice(0, 4)) {
          let log: string | undefined;
          if (run.app?.slug === "github-actions") {
            log = await github
              .issueText(owner, repo, `/actions/jobs/${run.id}/logs`)
              .then((text) => excerpt(text, 6_000))
              .catch(() => undefined);
          }
          checks.push({
            name: run.name,
            conclusion: run.conclusion,
            link: run.html_url ?? run.details_url,
            ...(log
              ? { log }
              : {
                  summary: [run.output?.title, run.output?.summary]
                    .filter(Boolean)
                    .join(": ")
                    .slice(0, 1_000),
                }),
          });
        }
        for (const s of statuses) {
          if (!["failure", "error"].includes(s.state)) continue;
          checks.push({
            name: s.context,
            conclusion: s.state,
            link: s.target_url ?? undefined,
            summary: s.description ?? "",
          });
        }
        return {
          pull: ref,
          commit: pull.head.sha.slice(0, 7),
          failing: checks,
          ...(failing.length > 4
            ? { more: `${failing.length - 4} more failing checks` }
            : {}),
        };
      },
    },
    {
      spec: {
        name: "deploy_status",
        description:
          "Is it live? For a repository, its latest deployment to each environment. For a PR, whether its merge is in each environment's latest deployment, or, while it's open, the previews deployed for it and links bots posted on it. Read-only.",
        inputSchema: object(
          { item: str(`${REPO}, or a PR as owner/repo#number`) },
          ["item"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const { owner, repo, number } = await readable(c, ref);
        const get = <T>(path: string): Promise<T> =>
          github.issueRequest<T>(owner, repo, "GET", path);
        const pull = number ? await pullOf(owner, repo, number) : undefined;
        const deployments = await get<
          Array<{
            id: number;
            sha: string;
            environment: string;
            created_at: string;
          }>
        >(
          pull && pull.state === "open"
            ? `/deployments?sha=${pull.head.sha}&per_page=20`
            : "/deployments?per_page=50",
        ).catch((error: unknown) => {
          if (error instanceof GitHubError && error.status === 403) {
            throw new Refused(
              "Kado's GitHub App can't read deployments yet; an admin approves the Deployments: read permission",
            );
          }
          throw error;
        });
        // Newest first: the first per environment is its latest.
        const latest = new Map<string, (typeof deployments)[number]>();
        for (const d of deployments) {
          if (!latest.has(d.environment)) latest.set(d.environment, d);
        }
        const environments = [];
        for (const d of latest.values()) {
          const [status] = await get<
            Array<{
              state: string;
              environment_url?: string;
              created_at: string;
            }>
          >(`/deployments/${d.id}/statuses?per_page=1`);
          let includes: boolean | undefined;
          if (pull?.merged && pull.merge_commit_sha) {
            const compared = await get<{ status?: string }>(
              `/compare/${pull.merge_commit_sha}...${d.sha}`,
            ).catch(() => undefined);
            includes = compared
              ? ["ahead", "identical"].includes(compared.status ?? "")
              : undefined;
          }
          environments.push({
            environment: d.environment,
            commit: d.sha.slice(0, 7),
            deployed: d.created_at,
            state: status?.state ?? "unknown",
            ...(status?.environment_url ? { url: status.environment_url } : {}),
            ...(includes !== undefined ? { has_this_pr: includes } : {}),
          });
        }
        // Previews some services only post as a comment, like Amplify's.
        const posted =
          number && pull?.state === "open"
            ? (
                await get<
                  Array<{
                    user: { type: string; login: string };
                    body: string;
                    html_url: string;
                  }>
                >(`/issues/${number}/comments?per_page=100`)
              )
                .filter(
                  (m) => m.user.type === "Bot" && /https?:\/\//.test(m.body),
                )
                .slice(-3)
                .map((m) => ({
                  by: m.user.login,
                  text: m.body.slice(0, 400),
                  link: m.html_url,
                }))
            : [];
        return {
          item: ref,
          ...(pull
            ? {
                pull: pull.merged ? "merged" : pull.state,
                ...(pull.merged ? { into: pull.base.ref } : {}),
              }
            : {}),
          environments,
          ...(posted.length ? { posted_by_bots: posted } : {}),
        };
      },
    },
    {
      spec: {
        name: "draft_release",
        description:
          "Write a release from the PRs merged since the last one, with GitHub's generated notes. A draft unless the person asked to publish it. Without a tag, the last release's patch version goes up one.",
        inputSchema: object(
          {
            repository: str(REPO),
            tag: str("the new tag, such as v1.4.0"),
            target: str(
              "branch or commit to release; the default branch otherwise",
            ),
            publish: bool("publish now instead of a draft, only when asked"),
          },
          ["repository"],
        ),
      },
      run: async (input, c) => {
        const { owner, repo } = await askedRepo(c, String(input.repository));
        const call = (method: string, path: string, body?: unknown) =>
          github.issueRequest(owner, repo, method, path, body);
        const last = (await call("GET", "/releases/latest").catch(
          () => undefined,
        )) as { tag_name?: string } | undefined;
        let tag = input.tag ? textValue.parse(input.tag).trim() : "";
        if (!tag) {
          const m = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(last?.tag_name ?? "");
          if (!m) {
            throw new Refused(
              last?.tag_name
                ? `the last release is ${last.tag_name}; say what to tag this one`
                : "there's no earlier release; say what to tag this one, such as v0.1.0",
            );
          }
          tag = `${m[1]}${m[2]}.${m[3]}.${Number(m[4]) + 1}`;
        }
        const supplied = z
          .string()
          .regex(/^\S+$/)
          .optional()
          .safeParse(input.target);

        if (!supplied.success) {
          throw new Refused("Specify a branch or commit to release");
        }

        const target =
          supplied.data ??
          (await readRepositorySettings(owner, repo)).default_branch;

        const notes = (await call("POST", "/releases/generate-notes", {
          tag_name: tag,
          target_commitish: target,
          ...(last?.tag_name ? { previous_tag_name: last.tag_name } : {}),
        }).catch(plainly(`write notes for ${tag}`))) as {
          name: string;
          body: string;
        };
        const release = (await call("POST", "/releases", {
          tag_name: tag,
          target_commitish: target,
          name: notes.name,
          body: notes.body,
          draft: input.publish !== true,
        }).catch(plainly(`create ${tag}`))) as { html_url: string };
        return {
          [input.publish === true ? "published" : "drafted"]: tag,
          ...(last?.tag_name ? { since: last.tag_name } : {}),
          link: release.html_url,
        };
      },
    },
  ];
};

/** owner/repo, or owner/repo#number. */
const repoRef = (ref: string) => {
  const match = /^([\w.-]+)\/([\w.-]+)(?:#(\d+))?$/.exec(ref.trim());
  if (!match) throw new Refused(`${ref} isn't a repository like owner/repo`);
  return {
    owner: match[1],
    repo: match[2],
    ...(match[3] ? { number: Number(match[3]) } : {}),
  } as { owner: string; repo: string; number?: number };
};

/**
 * Why GitHub won't merge a PR cleanly, by its mergeable_state. Only "clean"
 * (and "has_hooks", clean with server hooks) merges.
 */
const MERGE_BLOCKS: Record<string, string> = {
  dirty: "it conflicts with its base branch",
  blocked: "required checks or reviews haven't passed",
  behind: "its branch is behind its base; update_branch brings it up to date",
  unstable: "some of its checks are failing",
  draft: "it's a draft",
  unknown:
    "GitHub is still working out whether it can merge; try again in a minute",
};
