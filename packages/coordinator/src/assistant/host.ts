import type { AssignmentRecord, Coordinator } from "../coordinator";
import { CoordinatorError } from "../errors";
import { Refused, type AssistantContext, type Tool } from "./assistant";
import type { Guard } from "../guard/guard";
import {
  forSlack,
  loginMentions,
  refsToFix,
  repositoryOf,
  unlinkedMessage,
  workspaceRepositories,
  type SlackApi,
  type SlackInstallStore,
} from "../slack/api";

/**
 * What a code run may do on GitHub beyond its own change, like a person
 * with `gh` beside their editor: look things up, open linked tickets,
 * comment, and ask for reviews. Never settings or board-wide changes.
 */
const CODE_RUN_TOOLS = new Set([
  "search_issues",
  "list_repositories",
  "repository_facts",
  "read_file",
  "item_activity",
  "work_status",
  "comment",
  "create_issue",
  "update_issue",
  "request_review",
  // Reading what the work is built from or checked against.
  "figma",
  // Putting the Designer's frames in the org's Figma file, where allowed.
  "figma_write",
  // Pictures, for the roles and cards an organization allows.
  "image",
  "ci_logs",
  "deploy_status",
]);

/**
 * Kado's assistant tools, for an agent on a machine answering a
 * conversation turn. The agent calls them through `kado-assistant` with
 * its run's token; who's asking and where comes from the turn's assignment,
 * never from the agent.
 */
export class AssistantToolHost {
  public constructor(
    private readonly tools: ReadonlyArray<Tool>,
    private readonly coordinator: Coordinator,
    private readonly installs: SlackInstallStore,
    private readonly api: SlackApi,
    /** Checks each call before it acts; absent, the tools' own checks only. */
    private readonly guard?: Guard,
  ) {}

  /** The tools and what each takes, for the agent's instructions. */
  public describe(): Array<{
    name: string;
    description: string;
    input: unknown;
  }> {
    return this.tools.map((t) => ({
      name: t.spec.name,
      description: t.spec.description,
      input: t.spec.inputSchema,
    }));
  }

  public async run(
    name: string,
    input: Record<string, unknown>,
    assignment: AssignmentRecord,
    /** A person allowed this call after the guard held it. */
    options: { readonly allowed?: boolean } = {},
  ): Promise<unknown> {
    // The guard first, before anything is sent: a refusal stops the run,
    // a hold waits for a person, and the agent hears which.
    if (this.guard && !options.allowed) {
      const checked = await this.guard.check({ tool: name, input }, assignment);
      if (checked.verdict === "deny") {
        return { refused: checked.told, stop: true };
      }
      if (checked.verdict === "hold") return { held: checked.told };
    }
    const coding = (assignment.kind ?? "code") === "code";
    if (assignment.kind !== "converse" && !coding) {
      throw new CoordinatorError(
        "unauthorized",
        "only a conversation turn or a code run can use the assistant's tools",
      );
    }
    const onGitHub = assignment.source.context?.surface === "github";
    if (onGitHub && name.startsWith("propose_")) {
      return {
        refused:
          "proposals need Do it buttons, which only Slack has; do it directly if they asked, or say to ask in Slack",
      };
    }
    if (coding && !CODE_RUN_TOOLS.has(name)) {
      throw new CoordinatorError(
        "unauthorized",
        `a code run can't use ${name}`,
      );
    }
    const tool = this.tools.find((t) => t.spec.name === name);
    if (!tool) {
      throw new CoordinatorError("not_found", `there's no tool ${name}`);
    }
    try {
      return await tool.run(
        input,
        coding || onGitHub
          ? await this.codeContextOf(assignment, coding)
          : await this.contextOf(assignment),
      );
    } catch (error) {
      if (error instanceof Refused) return { refused: error.message };
      throw error;
    }
  }

  /**
   * A code run acts on GitHub like the person who asked for it would: in
   * their workspace's organizations, as them. Nothing goes to Slack.
   */
  private async codeContextOf(
    assignment: AssignmentRecord,
    coding = false,
  ): Promise<AssistantContext> {
    const c = assignment.source.context ?? {};
    const owner = String(c.owner ?? assignment.repository.split("/")[0]);
    const link = await this.coordinator.getOrgLink(owner.toLowerCase());
    const workspace = link
      ? await this.coordinator.getSlackWorkspace(link.team)
      : undefined;
    return {
      team: workspace?.team ?? "",
      channel: "",
      threadTs: "dm",
      user: "",
      userName: String(c.requestedBy ?? "Kado"),
      ...(c.requestedBy ? { login: String(c.requestedBy) } : {}),
      owners: workspace?.owners ?? [owner.toLowerCase()],
      workspaceName: workspace?.name,
      assignmentId: assignment.assignmentId,
      // A code run sees only its task's repositories, like the guard.
      ...(coding && this.guard
        ? {
            scope: await this.guard
              .runOf(assignment)
              .then((run) => [...run.repositories, ...run.related]),
          }
        : {}),
      // A GitHub conversation is about the issue's work, if any; a code run
      // is its own task.
      taskId:
        c.surface === "github"
          ? c.aboutTask
            ? String(c.aboutTask)
            : undefined
          : assignment.taskId,
      ...(c.surface === "github"
        ? {
            surface: "github" as const,
            where: `${String(c.owner)}/${String(c.repo)}#${String(c.issueNumber)}`,
          }
        : {}),
      post: async () => undefined,
    };
  }

  private async contextOf(
    assignment: AssignmentRecord,
  ): Promise<AssistantContext> {
    const c = assignment.source.context ?? {};
    const team = String(c.team);
    const workspace = await this.coordinator.getSlackWorkspace(team);
    const install = await this.installs.get(team);
    if (!workspace || !install) {
      throw new CoordinatorError("not_found", "the workspace is gone");
    }
    const channel = String(c.channel);
    const threadTs = String(c.threadTs);
    const checkin = c.checkin ? String(c.checkin) : undefined;
    // A check-in starts its thread when it first has something to say.
    const thread = async () =>
      checkin
        ? checkinThread(
            this.coordinator,
            this.api,
            install.botToken,
            assignment.taskId,
            channel,
            c.checkinName ? String(c.checkinName) : checkin,
          )
        : threadTs;
    return {
      team,
      channel,
      threadTs,
      user: String(c.slackUser),
      userName: String(c.userName ?? c.slackUser),
      ...(c.requestedBy ? { login: String(c.requestedBy) } : {}),
      owners: workspace.owners,
      workspaceName: workspace.name,
      assignmentId: assignment.assignmentId,
      ...(checkin ? { checkin } : {}),
      ...(c.aboutTask ? { taskId: String(c.aboutTask) } : {}),
      post: slackPost(
        this.coordinator,
        this.api,
        install.botToken,
        team,
        channel,
        thread,
        c.aboutTask ? String(c.aboutTask) : undefined,
        assignment.assignmentId,
      ),
    };
  }
}

/**
 * How a tool posts in a Slack conversation: GitHub logins become the
 * people's Slack mentions, in the thread `thread` names ("dm" for a DM).
 */
export const slackPost =
  (
    coordinator: Coordinator,
    api: SlackApi,
    token: string,
    team: string,
    channel: string,
    thread: () => Promise<string>,
    /** The task the conversation is about, and the turn asking, if any. */
    taskId?: string,
    asked?: string,
  ): AssistantContext["post"] =>
  async (written, blocks) => {
    const logins = loginMentions(written);
    const known = logins.length
      ? await coordinator.slackMentions(team, logins)
      : new Map<string, { user: string }>();
    // A bare #12 links when the conversation is about one task's repository.
    const about = taskId ? await coordinator.getTask(taskId) : undefined;
    const text = forSlack(
      written,
      new Map([...known].map(([login, m]) => [login, m.user])),
      {
        repositories: await workspaceRepositories(coordinator, team),
        ...(about && repositoryOf(about)
          ? { repository: repositoryOf(about) }
          : {}),
      },
    );
    // A reference that's still plain text goes back to the model once, to
    // be written as owner/repo#N; after that it posts as it is.
    const unlinked = refsToFix(`post:${team}:${channel}:${asked ?? ""}`, text);
    if (unlinked.length) throw new Refused(unlinkedMessage(unlinked));
    const ts = await thread();
    await api.call("chat.postMessage", token, {
      channel,
      ...(ts === "dm" ? {} : { thread_ts: ts }),
      text,
      ...(blocks ? { blocks: JSON.stringify(blocks) } : {}),
    });
  };

/**
 * A check-in's thread: the top-level post it started, or a new one. Two
 * posts at once share one thread, because the first to record it wins.
 */
export const checkinThread = async (
  coordinator: Coordinator,
  api: SlackApi,
  token: string,
  taskId: string,
  channel: string,
  /** What people call the board. */
  board: string,
  text = `_Checking in on ${board}…_`,
): Promise<string> => {
  const existing = (await coordinator.getTask(taskId))?.checkinTs;
  if (existing) return existing;
  const { ts } = await api.call<{ ts: string }>("chat.postMessage", token, {
    channel,
    text,
  });
  if (await coordinator.setTaskReply(taskId, "checkinTs", ts)) return ts;
  await api.call("chat.delete", token, { channel, ts }).catch(() => undefined);
  return (await coordinator.getTask(taskId))!.checkinTs!;
};
