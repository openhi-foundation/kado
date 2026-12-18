import { checkinThread } from "../assistant/host";
import type { AssignmentRecord, Coordinator, TaskRecord } from "../coordinator";
import type { TaskReplies } from "../replies";
import type { PostedScreenshot } from "../screenshots";
import { orgOf } from "../substrate/utils/strings";
import {
  ADD_LOGIN_ACTION,
  CANCEL_ACTION,
  mrkdwn,
  repositoryOf,
  SlackError,
  type SlackApi,
  type SlackInstallStore,
} from "./api";

/** Where a Slack task was asked for: the thread its replies go in. */
export interface SlackThread {
  readonly team: string;
  readonly channel: string;
  readonly threadTs: string;
}

export const threadOf = (task: {
  source: TaskRecord["source"];
}): SlackThread | undefined => {
  const c = task.source.context;
  if (task.source.kind !== "slack" || !c?.team || !c.channel || !c.threadTs) {
    return undefined;
  }
  return {
    team: String(c.team),
    channel: String(c.channel),
    threadTs: String(c.threadTs),
  };
};

/**
 * Kado's replies in a Slack thread: one status message per task, edited
 * in place, and plain replies for everything else.
 */
export class SlackReplies implements TaskReplies {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly installs: SlackInstallStore,
    private readonly api: SlackApi,
  ) {}

  /** Post in a thread as the workspace's bot. */
  public async post(thread: SlackThread, text: string): Promise<string> {
    const token = await this.token(thread.team);
    const posted = await this.api.call<{ ts: string }>(
      "chat.postMessage",
      token,
      { channel: thread.channel, thread_ts: thread.threadTs, text },
    );
    return posted.ts;
  }

  /**
   * A QA report in a thread: the text, an "Add login" button when it needs
   * one, and its screenshots as real files.
   */
  public async postReport(
    thread: SlackThread,
    text: string,
    files: ReadonlyArray<PostedScreenshot>,
    addLogin?: { owner: string; repo: string },
  ): Promise<void> {
    const token = await this.token(thread.team);
    // A section holds 3000 characters; the full text still goes as `text`.
    const shown = text.length > 2_900 ? `${text.slice(0, 2_899)}…` : text;
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: shown } },
      ...(addLogin
        ? [
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  action_id: ADD_LOGIN_ACTION,
                  text: { type: "plain_text", text: "Add login" },
                  value: JSON.stringify({
                    owner: addLogin.owner,
                    repo: addLogin.repo,
                    channel: thread.channel,
                    threadTs: thread.threadTs,
                  }),
                },
              ],
            },
          ]
        : []),
    ];
    await this.api.call("chat.postMessage", token, {
      channel: thread.channel,
      thread_ts: thread.threadTs,
      text,
      blocks: JSON.stringify(blocks),
    });
    await this.api.uploadFiles(token, {
      channel: thread.channel,
      threadTs: thread.threadTs,
      files: files.map((f) => ({
        name: f.name,
        ...(f.caption ? { title: f.caption } : {}),
        body: f.body,
      })),
    });
  }

  /**
   * Write the task's status message: its first line, then whatever else it
   * carries (the agent's summary, provenance), kept on the task so later
   * line changes can rewrite the whole message.
   */
  public async status(
    task: TaskRecord,
    line: string,
    rest?: string,
    options: { cancellable?: boolean } = {},
  ) {
    const thread = threadOf(task);
    if (!thread) return;
    if (rest !== undefined) {
      await this.coordinator.setTaskStatusRest(task.taskId, rest);
    }
    const body = rest ?? task.statusRest ?? "";
    const text = [mrkdwn(this.linked(task, line), repositoryOf(task)), body]
      .filter(Boolean)
      .join("\n\n");
    const token = await this.token(thread.team);
    // A Cancel button while the work is still going; none once it's done.
    const blocks = JSON.stringify([
      { type: "section", text: { type: "mrkdwn", text } },
      ...(options.cancellable
        ? [
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  action_id: CANCEL_ACTION,
                  text: { type: "plain_text", text: "Cancel" },
                  value: task.taskId,
                  style: "danger",
                },
              ],
            },
          ]
        : []),
    ]);
    if (task.statusCommentId) {
      await this.api.call("chat.update", token, {
        channel: thread.channel,
        ts: task.statusCommentId,
        text,
        blocks,
      });
      return;
    }
    const posted = await this.api.call<{ ts: string }>(
      "chat.postMessage",
      token,
      {
        channel: thread.channel,
        thread_ts: thread.threadTs,
        text,
        blocks,
      },
    );
    const ts = posted.ts;
    const recorded = await this.coordinator.setTaskReply(
      task.taskId,
      "statusCommentId",
      ts,
    );
    if (!recorded) {
      // Another delivery posted the status first; keep that one.
      await this.api
        .call("chat.delete", token, { channel: thread.channel, ts })
        .catch(() => undefined);
      const current = await this.coordinator.getTask(task.taskId);
      if (current) await this.status(current, line, rest, options);
    }
  }

  public async setStatusLine(task: TaskRecord, line: string) {
    if (!threadOf(task)) return false;
    await this.status(task, line);
    return true;
  }

  public async askForHelp(task: TaskRecord, text: string) {
    const thread = threadOf(task);
    if (!thread) return false;
    const user = task.source.context?.slackUser;
    await this.post(
      thread,
      `${user ? `<@${String(user)}> ` : ""}${mrkdwn(text, repositoryOf(task))}`,
    );
    return true;
  }

  /**
   * Show Kado is working on a message: a short italic placeholder in the
   * conversation, which becomes the answer when it comes, and in a DM
   * Slack's "is thinking" status too. Returns the placeholder's timestamp.
   */
  public async working(
    team: string,
    channel: string,
    messageTs: string,
    threadTs: string,
  ): Promise<string | undefined> {
    const token = await this.token(team).catch(() => undefined);
    if (!token) return undefined;
    if (channel.startsWith("D")) {
      await this.api
        .call("assistant.threads.setStatus", token, {
          channel_id: channel,
          thread_ts: threadTs === "dm" ? messageTs : threadTs,
          status: "is thinking…",
        })
        .catch(() => undefined);
    }
    const posted = await this.api
      .call<{ ts: string }>("chat.postMessage", token, {
        channel,
        ...(threadTs === "dm" ? {} : { thread_ts: threadTs }),
        text: workingLine(messageTs),
      })
      .catch(() => undefined);
    return posted?.ts;
  }

  /**
   * Turn the placeholder into the answer (or a new line of progress), or
   * post it when there's no placeholder to edit.
   */
  public async settle(
    team: string,
    channel: string,
    threadTs: string,
    placeholderTs: string | undefined,
    text: string,
  ) {
    const token = await this.token(team);
    if (placeholderTs) {
      try {
        await this.api.call("chat.update", token, {
          channel,
          ts: placeholderTs,
          text,
        });
        return;
      } catch {
        // Deleted, or too old to edit: post it instead.
      }
    }
    await this.say(team, channel, threadTs, text);
  }

  /**
   * A check-in's summary at the top of its thread: the post that opened the
   * thread becomes it, or it opens one. Returns the thread.
   */
  public async checkinSummary(
    taskId: string,
    team: string,
    channel: string,
    board: string,
    text: string,
  ): Promise<string> {
    const token = await this.token(team);
    const opened = (await this.coordinator.getTask(taskId))?.checkinTs;
    if (opened) {
      await this.api.call("chat.update", token, { channel, ts: opened, text });
      return opened;
    }
    return checkinThread(
      this.coordinator,
      this.api,
      token,
      taskId,
      channel,
      board,
      text,
    );
  }

  /** Add a reaction to a message; nothing if Slack refuses it. */
  public async react(
    team: string,
    channel: string,
    messageTs: string,
    name: string,
  ) {
    const token = await this.token(team).catch(() => undefined);
    if (!token) return;
    await this.api
      .call("reactions.add", token, { channel, timestamp: messageTs, name })
      .catch(() => undefined);
  }

  /** Post in a conversation: in its thread, or straight into a DM. */
  public async say(
    team: string,
    channel: string,
    threadTs: string,
    text: string,
  ) {
    const token = await this.token(team);
    await this.api.call("chat.postMessage", token, {
      channel,
      ...(threadTs === "dm" ? {} : { thread_ts: threadTs }),
      text,
    });
  }

  /** Post a top-level message in a channel; false when the workspace isn't installed. */
  public async notifyChannel(
    team: string,
    channel: string,
    text: string,
  ): Promise<boolean> {
    const install = await this.installs.get(team);
    if (!install) {
      return false;
    }

    await this.api.call("chat.postMessage", install.botToken, {
      channel,
      text,
    });
    return true;
  }

  /** A DM to one person: open the conversation, then post in it. */
  public async direct(
    team: string,
    user: string,
    text: string,
  ): Promise<string> {
    const token = await this.token(team);
    const opened = await this.api.call<{ channel?: { id: string } }>(
      "conversations.open",
      token,
      { users: user },
    );
    if (!opened.channel?.id) throw new SlackError("no_dm", user);
    await this.api.call("chat.postMessage", token, {
      channel: opened.channel.id,
      text,
    });
    return opened.channel.id;
  }

  /** "PR #5" as a link to it, once the task has one. */
  private linked(task: TaskRecord, line: string) {
    if (!task.pullRequestUrl || !task.pullRequestNumber) return line;
    const label = `PR #${task.pullRequestNumber}`;
    return line.replace(label, `<${task.pullRequestUrl}|${label}>`);
  }

  private async token(team: string): Promise<string> {
    const install = await this.installs.get(team);
    if (!install) throw new SlackError("not_installed", team);
    return install.botToken;
  }
}

/** What Kado says while it works, varied so it reads like a person. */
const WORKING = [
  "Looking into it…",
  "Thinking this through…",
  "Digging in…",
  "Working on it…",
  "Mulling it over…",
  "On it…",
  "Give me a moment…",
  "Pulling that together…",
] as const;

/** A working line, picked from the message so a retry shows the same one. */
export const workingLine = (seed: string) => {
  let n = 0;
  for (const ch of seed) n = (n * 31 + ch.charCodeAt(0)) % 1_000_003;
  return `_${WORKING[n % WORKING.length]}_`;
};

/**
 * What a turn waiting for a machine says: a machine is starting, or every
 * one its pool may run is busy, and with what.
 */
export const waitingLine = async (
  coordinator: Coordinator,
  assignment: AssignmentRecord,
  all: ReadonlyArray<AssignmentRecord>,
): Promise<string> => {
  const pool = assignment.poolId
    ? await coordinator.pools.get(assignment.poolId)
    : undefined;
  const busy = all.filter(
    (a) =>
      a.poolId === assignment.poolId &&
      ["claimed", "running", "waiting_for_input"].includes(a.state),
  );
  if (pool && busy.length >= pool.slots) {
    // Pools can be shared: name only this organization's own work.
    const owner = orgOf(assignment.repository);
    const on = busy
      .filter((a) => orgOf(a.repository) === owner)
      .map((a) => a.title)
      .filter(Boolean)
      .slice(0, 2)
      .join("; ");
    return `_Every machine I have here is busy${on ? ` (${on})` : ""}; I'll answer as soon as one is free…_`;
  }
  return "_Starting a machine for this; give me a minute…_";
};

/**
 * Conversation turns still waiting for a machine after 20 seconds get one
 * line saying so, from the scheduled backstop. Returns how many.
 */
export const nudgeSlowTurns = async (
  coordinator: Coordinator,
  replies: SlackReplies,
  now: Date = new Date(),
): Promise<number> => {
  let nudged = 0;
  const all = await coordinator.listAssignments();
  for (const assignment of all.filter((a) => a.state === "queued")) {
    if (assignment.kind !== "converse") continue;
    // Nobody is waiting on a check-in.
    if (assignment.source.context?.checkin) continue;
    if (now.getTime() - Date.parse(assignment.createdAt) < 20_000) continue;
    if (!(await coordinator.claimEvent("nudge", assignment.assignmentId))) {
      continue;
    }
    const c = assignment.source.context ?? {};
    await replies
      .settle(
        String(c.team),
        String(c.channel),
        String(c.threadTs),
        c.placeholderTs ? String(c.placeholderTs) : undefined,
        await waitingLine(coordinator, assignment, all),
      )
      .catch(() => undefined);
    nudged++;
  }
  return nudged;
};
