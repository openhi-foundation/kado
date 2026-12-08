import { capTier, isTerminal, type RoleDefinition } from "@kado/protocol";
import type { SlackAdmin } from "./admin";
import {
  ADD_LOGIN_ACTION,
  ADD_LOGIN_VIEW,
  CANCEL_ACTION,
  linkedAfterRun,
  SlackApi,
  verifySlackSignature,
  type SlackAppSettings,
  type SlackInstallStore,
} from "./api";
import { conversationImages } from "./images";
import type { SlackLogins, ViewSubmission } from "./logins";
import type { SlackOnboarding } from "./onboarding";
import { SlackReplies, type SlackThread } from "./replies";
import {
  conversationOf,
  trim,
  type AssistantContext,
} from "../assistant/assistant";
import { slackPost } from "../assistant/host";
import type { ChatMessage } from "../assistant/model";
import { DISCARD, DO_IT, type Proposals } from "../assistant/proposals";
import type { TurnOutcome } from "../assistant/turn";
import {
  slackImages,
  type FoundImage,
  type SkippedFile,
  type SlackFile,
} from "../attachments";
import type {
  Coordinator,
  CreateTaskInput,
  SlackWorkspaceRecord,
  StoredAttachment,
  TaskRecord,
} from "../coordinator";
import { CoordinatorError } from "../errors";
import type { GitHubApp } from "../github/app";
import {
  CANCEL,
  gateGuidance,
  requestedAgent,
  SELF_CHECK,
} from "../github/integration";
import { atLeast, type RepositoryAccess } from "../github/oauth";
import type { HeldActions } from "../guard/held";
import { ALLOW_HELD, DENY_HELD } from "../guard/outbound";
import type {
  IncomingRequest,
  IngressEnvelope,
  IngressReply,
  Integration,
} from "../ingress";
import type { ModelFor } from "../models/metered";
import { route, type Route } from "../models/router";

/**
 * Who people are on GitHub, and onboarding. With these, what someone may
 * direct is their GitHub access; without them (no OAuth client set), any
 * full member may direct the workspace's organizations.
 */
export interface SlackPeople {
  readonly onboarding: SlackOnboarding;
  readonly access: RepositoryAccess;
}

/**
 * Kado's conversations: the router that tells work from talk and picks a
 * tier, the instructions a conversation turn's agent gets, and proposals.
 */
export interface SlackAssistant {
  readonly proposals: Proposals;
  /** The router's model, when the installation has one; its calls count toward the org's spend. */
  readonly router: ModelFor;
  /** An organization's roles, for the router to pick one from. */
  readonly roles?: (owner: string) => Promise<ReadonlyArray<RoleDefinition>>;
  /** What a conversation turn's agent is told: who, where, the tools, the conversation so far. */
  readonly instructions: (
    context: Omit<AssistantContext, "post">,
    history: ReadonlyArray<ChatMessage>,
    text: string,
  ) => Promise<string>;
  /**
   * Answer a turn here in the coordinator with Kado's own tools, when the
   * router says it needs no machine. Absent, every turn goes to a machine.
   */
  readonly answer?: (args: {
    readonly context: AssistantContext;
    /** The organization the turn counts against. */
    readonly owner: string;
    /** The conversation so far, the new message last. */
    readonly messages: ReadonlyArray<ChatMessage>;
    readonly turnId: string;
    /** The conversation's saved images, for the model to look at. */
    readonly images?: ReadonlyArray<StoredAttachment>;
  }) => Promise<TurnOutcome>;
}

/** Conversation turns carry their organization in a repository name no repository has. */
export const CONVERSATION_REPO = "_conversation";

/** The App Home button that starts a conversation in a DM. */
const ASK_KADO = "kado_home_ask";

const USE_HERE =
  /^use\s+<?(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\|[^>]*)?>?\s+(?:here|in this channel)\s*\.?$/i;

/** The parts of Slack's Events API payload Kado reads. */
interface SlackEventPayload {
  readonly type: string;
  /** Set on button presses (`block_actions`), from the interactivity payload. */
  readonly user_id?: string;
  readonly actions?: ReadonlyArray<{ action_id: string; value?: string }>;
  /** Where the pressed button's message is. */
  readonly message_ts?: string;
  readonly action_channel?: string;
  /** The thread the pressed message is in, when it's in one. */
  readonly action_thread?: string;
  readonly challenge?: string;
  readonly event_id?: string;
  readonly team_id?: string;
  /** The workspace the event happened in, which in a Slack Connect channel may not be `team_id`. */
  readonly context_team_id?: string;
  /** Set when the channel is shared with another organization (Slack Connect). */
  readonly is_ext_shared_channel?: boolean;
  readonly event?: {
    readonly type: string;
    readonly subtype?: string;
    readonly user?: string;
    readonly bot_id?: string;
    readonly text?: string;
    readonly channel?: string;
    readonly channel_type?: string;
    readonly ts?: string;
    readonly thread_ts?: string;
    /** Files shared with the message, such as screenshots. */
    readonly files?: ReadonlyArray<SlackFile>;
    /** `app_home_opened`: which tab of Kado's App Home. */
    readonly tab?: string;
  };
}

interface SlackUser {
  readonly id: string;
  readonly team_id?: string;
  readonly deleted?: boolean;
  readonly is_bot?: boolean;
  readonly is_restricted?: boolean;
  readonly is_ultra_restricted?: boolean;
  readonly real_name?: string;
  readonly profile?: { display_name?: string; real_name?: string };
}

/** Thread replies that still count as someone talking. */
const REPLY_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

const HELP =
  /^\s*(help|i need help|talk to (someone|a human|a person)|contact (support|the kado team)|support)\s*[.!?]*\s*$/i;

const STATUS_QUESTION =
  /^\s*(what are you (working on|doing)|what's on your plate|status|queue)\s*\??\s*$/i;

/** Kado's own mention, and any other, out of the request text. */
const withoutMentions = (text: string) =>
  text
    .replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Kado's own mention out of a message, keeping other people's as
 * `<@U123>` so the conversation can tell who was named. A mention that
 * opens the message only addresses Kado and goes; one inside a sentence
 * ("what is @Kado?") is part of what was said, so it reads "Kado".
 */
export const withoutKado = (text: string, botUserId: string) =>
  text
    .replace(
      /<@([A-Z0-9]+)(\|[^>]*)?>([,:]?)/g,
      (_whole, id: string, _label, punct: string, at: number) => {
        if (id !== botUserId) return `<@${id}>${punct}`;
        // Only whitespace and other mentions before it: it addresses Kado.
        const before = text.slice(0, at).replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, "");
        return before.trim() ? `Kado${punct}` : "";
      },
    )
    .replace(/\s+/g, " ")
    .trim();

/**
 * Repositories a request names, in order: GitHub links first, then bare
 * `owner/repo`. Slack wraps links as `<url|label>`.
 */
export const namedRepositories = (
  text: string,
): Array<{ owner: string; repo: string; linked: boolean }> => {
  const found: Array<{ owner: string; repo: string; linked: boolean }> = [];
  const clean = (repo: string) =>
    repo.replace(/\.git$/, "").replace(/[.,;:]+$/, "");
  for (const m of text.matchAll(
    /github\.com\/([A-Za-z0-9][\w-]*)\/([\w.-]+)/g,
  )) {
    found.push({ owner: m[1], repo: clean(m[2]), linked: true });
  }
  for (const m of text.matchAll(
    /(?:^|[\s(`'"|])([A-Za-z0-9][\w-]*)\/([A-Za-z0-9][\w.-]*)(?=$|[\s)`'",;:!?>#]|\.(?:\s|$))/g,
  )) {
    found.push({ owner: m[1], repo: clean(m[2]), linked: false });
  }
  return found;
};

/** The issue a request names: a GitHub link, `owner/repo#12`, or `#12`. */
export const namedIssue = (
  text: string,
  owner: string,
  repo: string,
): number | undefined => {
  const same = (o: string, r: string) =>
    o.toLowerCase() === owner.toLowerCase() &&
    r.toLowerCase() === repo.toLowerCase();
  for (const m of text.matchAll(
    /github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/g,
  )) {
    if (same(m[1], m[2])) return Number(m[3]);
  }
  for (const m of text.matchAll(/([\w.-]+)\/([\w.-]+)#(\d+)\b/g)) {
    if (same(m[1], m[2])) return Number(m[3]);
  }
  const bare = /(?:^|\s)#(\d+)\b/.exec(text);
  return bare ? Number(bare[1]) : undefined;
};

/** What a machine is told about a turn Kado started without one. */
const handedOff = (handoff: {
  reason: string;
  done: ReadonlyArray<string>;
}): Array<string> => [
  `Kado started on this message without a machine and handed it to you because ${handoff.reason}.`,
  ...(handoff.done.length
    ? [
        "It already made these tool calls; don't repeat what they did:",
        ...handoff.done.map((call) => `- ${call}`),
      ]
    : []),
];

/**
 * Slack through the Kado app. Members (not guests, not people from other
 * workspaces in a shared channel) of a workspace Kado serves can mention
 * it or DM it with a request, for the GitHub owners that workspace may
 * direct and no others.
 */
export class SlackIntegration implements Integration {
  public readonly source = "slack";
  /** Slack wants a 200, quickly; the work happens from the queue. */
  public readonly acknowledge = 200;
  /** Logins for QA runs, added through a modal; absent, no modal opens. */
  private logins?: SlackLogins;
  private held?: Pick<HeldActions, "decide">;

  /** Which served workspace a channel's messages belong to, by the install that got them. */
  private readonly channelHomes = new Map<string, string>();
  private workspaceList?: {
    at: number;
    list: Awaited<ReturnType<Coordinator["listSlackWorkspaces"]>>;
  };

  public constructor(
    private readonly settings: SlackAppSettings,
    private readonly installs: SlackInstallStore,
    private readonly coordinator: Coordinator,
    private readonly replies: SlackReplies,
    private readonly github?: GitHubApp,
    private readonly api: SlackApi = new SlackApi(),
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly now: () => Date = () => new Date(),
    private readonly people?: SlackPeople,
    /** The Kado team's channel, for help and access requests. */
    private readonly admin?: SlackAdmin,
    private readonly helper?: SlackAssistant,
  ) {}

  /** Let people add QA logins from an "Add login" button. */
  public withLogins(logins: SlackLogins | undefined): this {
    this.logins = logins;
    return this;
  }

  /** Allow and Deny on what the guard held. */
  public withHeld(held: Pick<HeldActions, "decide"> | undefined): this {
    this.held = held;
    return this;
  }

  /** Allow or Deny on a held post or action. Returns whether it was one. */
  private async pressedHeld(payload: SlackEventPayload): Promise<boolean> {
    const action = payload.actions?.find(
      (a) => a.action_id === ALLOW_HELD || a.action_id === DENY_HELD,
    );
    if (!action?.value || !payload.user_id || !payload.team_id) return false;
    if (!this.held) return true;
    const team = payload.team_id;
    const install = await this.installs.get(team);
    if (!install) return true;
    const login = (await this.coordinator.getSlackUser(payload.user_id))?.login;
    // Guests, bots and people from another workspace don't decide.
    const member = await this.member(
      install.botToken,
      payload.user_id,
      team,
    ).catch(() => undefined);
    const answer = await this.held.decide(
      action.value,
      action.action_id === ALLOW_HELD,
      {
        team,
        ...(login ? { login } : {}),
        ...(member ? {} : { guest: true }),
        ...(payload.action_channel
          ? {
              at: {
                kind: "slack" as const,
                channel: payload.action_channel,
                ...(payload.message_ts
                  ? { messageTs: payload.message_ts }
                  : {}),
                ...(payload.action_thread
                  ? { threadTs: payload.action_thread }
                  : {}),
              },
            }
          : {}),
      },
    );
    // A held post that was sent is back in place of its notice; anything
    // else, the notice says what came of it.
    if (
      !(answer.sent && answer.kind === "slack") &&
      answer.kind &&
      payload.message_ts &&
      payload.action_channel
    ) {
      const text = `${answer.text} _(by <@${payload.user_id}>)_`;
      await this.api.call("chat.update", install.botToken, {
        channel: payload.action_channel,
        ts: payload.message_ts,
        text,
        blocks: JSON.stringify([
          { type: "section", text: { type: "mrkdwn", text } },
        ]),
      });
    } else if (!answer.kind && payload.action_channel) {
      await this.api.call("chat.postEphemeral", install.botToken, {
        channel: payload.action_channel,
        user: payload.user_id,
        text: answer.text,
      });
    }
    return true;
  }

  public verify(
    request: IncomingRequest,
  ): Promise<IngressEnvelope | IngressReply> {
    verifySlackSignature(
      this.settings.signingSecret,
      request.headers,
      request.body,
      this.now().getTime() / 1000,
    );
    let payload: SlackEventPayload;
    try {
      if (request.body.startsWith("payload=")) {
        // A button press comes form-encoded, with its own shape.
        const action = JSON.parse(
          new URLSearchParams(request.body).get("payload") ?? "{}",
        ) as {
          type: string;
          trigger_id?: string;
          team?: { id: string };
          user?: { id: string };
          actions?: ReadonlyArray<{ action_id: string; value?: string }>;
          container?: { message_ts?: string; thread_ts?: string };
          message?: { thread_ts?: string };
          channel?: { id: string };
          view?: ViewSubmission["view"];
        };
        // Logins are handled while Slack waits, never queued: the modal
        // must open within seconds of the press, and its values must not
        // sit in a queue.
        const login = this.loginAction(action);
        if (login) return login;
        if (action.type !== "block_actions" || !action.trigger_id) {
          return Promise.resolve({ reply: { status: 200, body: {} } });
        }
        return Promise.resolve({
          source: this.source,
          deliveryId: `action:${action.trigger_id}`,
          receivedAt: this.now().toISOString(),
          payload: {
            type: "block_actions",
            team_id: action.team?.id,
            user_id: action.user?.id,
            actions: action.actions,
            message_ts: action.container?.message_ts,
            action_channel: action.channel?.id,
            action_thread:
              action.message?.thread_ts ?? action.container?.thread_ts,
          },
        });
      }
      payload = JSON.parse(request.body) as SlackEventPayload;
    } catch {
      throw new CoordinatorError("bad_request", "body is not valid JSON");
    }
    if (payload.type === "url_verification") {
      return Promise.resolve({
        reply: { status: 200, body: { challenge: payload.challenge } },
      });
    }
    if (payload.type !== "event_callback" || !payload.event_id) {
      return Promise.resolve({ reply: { status: 200, body: {} } });
    }
    return Promise.resolve({
      source: this.source,
      deliveryId: payload.event_id,
      receivedAt: this.now().toISOString(),
      payload,
    });
  }

  public async normalize(
    envelope: IngressEnvelope,
  ): Promise<CreateTaskInput | undefined> {
    const payload = envelope.payload as SlackEventPayload;
    if (payload.type === "block_actions") {
      await this.pressed(payload);
      return undefined;
    }
    const event = payload.event;
    const team = await this.homeTeam(payload);
    if (event?.type === "app_home_opened" && team && event.user) {
      if (event.tab === "home") await this.home(team, event.user);
      return undefined;
    }
    if (!event || !team || !event.user || !event.channel || !event.ts) {
      return undefined;
    }
    const direct =
      event.type === "message" && event.channel_type === "im" && !event.subtype;
    // Never act on a bot, Kado included.
    if (event.bot_id) return undefined;
    // An answer to a check-in's ask, in its thread or in Kado's DM, is a reply.
    await this.coordinator
      .noteCheckinReply(team, event.user, {
        channel: event.channel,
        threadTs: event.thread_ts,
        direct,
      })
      .catch(() => undefined);
    // The Kado team answering in the admin channel: pass it on.
    if (
      event.thread_ts &&
      this.admin &&
      (await this.admin.relay(
        team,
        event.channel,
        event.thread_ts,
        withoutMentions(event.text ?? ""),
      ))
    ) {
      return undefined;
    }
    // A thread handed to the Kado team belongs to them: what's said there
    // goes to their thread, and Kado doesn't answer.
    if (event.thread_ts && this.admin) {
      const user = event.user;
      if (
        await this.admin.forward(
          { team, channel: event.channel, threadTs: event.thread_ts },
          () => this.nameOf(team, user),
          withoutMentions(event.text ?? ""),
        )
      ) {
        return undefined;
      }
    }
    // A reply in a thread whose task is waiting on a question answers it,
    // mention or not. Every other plain channel message is none of Kado's
    // business, and costs one read to find that out.
    const reply =
      event.type === "message" &&
      (!event.subtype || REPLY_SUBTYPES.has(event.subtype)) &&
      Boolean(event.thread_ts);
    // The work this thread is about, if any, and whether it waits on an
    // answer.
    // A top-level reply in a DM goes to the latest urgent DM Kado sent, and
    // to the run that DM is waiting on.
    const urgent =
      direct && !event.thread_ts
        ? await this.coordinator.getUrgentDm(team, event.user)
        : undefined;
    const dmReply = urgent?.channel === event.channel ? urgent : undefined;
    const threadTask = event.thread_ts
      ? await this.coordinator.taskForConversation(
          `slack:${team}:${event.channel}:${event.thread_ts}`,
        )
      : dmReply?.taskId
        ? await this.coordinator.getTask(dmReply.taskId)
        : undefined;
    const waiting = threadTask ? await this.waitingOn(threadTask) : undefined;
    // A run that stopped waiting no longer takes this person's DMs.
    if (dmReply?.taskId && !waiting) {
      await this.forgetDmTask(team, event.user, dmReply);
    }
    // A reply in a thread where someone is talking with the assistant is
    // the next thing they say.
    const conversing =
      (event.thread_ts || dmReply) && this.helper
        ? Boolean(
            await this.coordinator.getChat(
              conversationOf({
                team,
                channel: event.channel,
                threadTs: event.thread_ts ?? "dm",
              }),
            ),
          )
        : false;
    // Replies about a thread's work need the router to tell them from
    // people talking among themselves.
    const followed = Boolean(
      waiting || conversing || (threadTask && this.helper),
    );
    if (!followed && event.type !== "app_mention" && !direct) {
      return undefined;
    }
    if (followed && !reply && event.type !== "app_mention" && !direct) {
      return undefined;
    }
    // A mention in a followed thread arrives twice, as a message and as an
    // app_mention, each its own event: answer the message once.
    if (
      !(await this.coordinator.claimMessage(
        `${team}:${event.channel}:${event.ts}`,
        envelope.deliveryId,
      ))
    ) {
      return undefined;
    }

    const workspace = await this.coordinator.getSlackWorkspace(team);
    const install = await this.installs.get(team);
    if (!workspace || !install) {
      this.ignore("workspace is not served", { team });
      return undefined;
    }
    if (event.user === install.botUserId) return undefined;

    const user = await this.member(install.botToken, event.user, team);
    if (!user) return undefined;

    const thread: SlackThread = {
      team,
      channel: event.channel,
      threadTs: event.thread_ts ?? event.ts,
    };
    const text = withoutKado(event.text ?? "", install.botUserId);

    // Who they are on GitHub decides what they may direct: hold the request
    // until they've signed in once.
    let login: string | undefined;
    if (this.people) {
      const linked = await this.coordinator.getSlackUser(user.id);
      login = linked?.login;
      // Older sign-ins didn't keep the workspace; mentions need it.
      if (linked && !linked.team) {
        await this.coordinator.putSlackUser(user.id, linked.login, team);
      }
      if (!login) {
        await this.coordinator.holdSlackRequest(user.id, envelope);
        if (
          await this.coordinator.claimEvent("slack-reply", envelope.deliveryId)
        ) {
          await this.api.call("chat.postEphemeral", install.botToken, {
            channel: thread.channel,
            user: user.id,
            thread_ts: event.thread_ts,
            text: `Before I can work for you, <${this.people.onboarding.signInLink(team, user.id)}|sign in to GitHub> so I know who you are. I'll pick this request up as soon as you have.`,
          });
        }
        return undefined;
      }
      if (
        direct &&
        (await this.people.onboarding.message(
          team,
          user.id,
          event.channel,
          text,
          login,
          install.botToken,
        ))
      ) {
        return undefined;
      }
    }
    if (workspace.owners.length === 0) {
      await this.replyOnce(
        envelope,
        thread,
        "I'm not set up for this workspace yet. Whoever added me is linking its GitHub organizations; I'll be ready once they have.",
      );
      return undefined;
    }

    if (CANCEL.test(text) && event.thread_ts) {
      await this.replyOnce(
        envelope,
        thread,
        await this.cancel(
          `slack:${team}:${event.channel}:${event.thread_ts}`,
          user.id,
          login,
        ),
      );
      return undefined;
    }

    if (HELP.test(text)) {
      await this.replyOnce(
        envelope,
        thread,
        await this.help(team, thread, user, login, text),
      );
      return undefined;
    }

    if (STATUS_QUESTION.test(text)) {
      await this.replyOnce(
        envelope,
        thread,
        await this.workList(workspace, login),
      );
      return undefined;
    }

    const use = USE_HERE.exec(text);
    if (use && !direct) {
      await this.replyOnce(
        envelope,
        thread,
        await this.useHere(workspace, thread.channel, use[1], use[2], login),
      );
      return undefined;
    }

    // Machines answer. Until a workspace has some, Kado is plain software.
    const runtime = await this.coordinator.runtimeFor(workspace.owners);
    if (!runtime) {
      await this.replyOnce(
        envelope,
        thread,
        await this.noRuntime(workspace, thread),
      );
      return undefined;
    }
    // A file shared in a thread with nothing said: context, not a request.
    if (!text && followed && event.type !== "app_mention" && !direct) {
      this.ignore("a file with nothing said", { team });
      return undefined;
    }
    // A reply in a conversation that doesn't mention Kado may be people
    // talking to each other: the router decides whether Kado is needed,
    // and whether it answers a question the thread's work is waiting on.
    // The message copy of a mention counts too: whichever of the pair
    // arrives first is the one answered.
    const mentioned =
      event.type === "app_mention" ||
      direct ||
      (event.text ?? "").includes(`<@${install.botUserId}>`);
    const optional = followed && !mentioned;
    const routed = this.helper
      ? await route(
          await this.helper.router({ org: runtime.owner, purpose: "routing" }),
          text,
          {
            replying: conversing,
            optional,
            roles: await this.helper
              .roles?.(runtime.owner)
              .catch(() => undefined),
            ...(optional ? { recent: await this.recentLines(thread) } : {}),
            ...(waiting ? { question: waiting.question } : {}),
          },
        )
      : waiting
        ? {
            intent: "answer" as const,
            tier: "standard" as const,
            machine: true,
          }
        : { intent: "work" as const, tier: "standard" as const, machine: true };
    if (routed.intent === "answer" && waiting) {
      const said = await this.answer(waiting.task, text, user.id, login);
      // The run no longer waits on this person, so later DMs aren't for it.
      if (dmReply?.taskId) await this.forgetDmTask(team, event.user, dmReply);
      await this.replyOnce(envelope, thread, said);
      return undefined;
    }
    if (routed.intent === "none") {
      // Kept, so a later turn knows what was said.
      await this.keepLine(thread, user.id, displayName(user), text);
      this.ignore("not for Kado", { team });
      return undefined;
    }
    // A request said in the thread of work that's going is for the agent
    // doing it: steer it, for whoever asked for the work or anyone who can
    // write to its repository.
    if (threadTask && text && routed.intent === "work" && !waiting) {
      const said = await this.steer(threadTask, event.ts, user.id, login, text);
      if (said) {
        await this.replyOnce(envelope, thread, said);
        return undefined;
      }
    }
    // Talk goes to the assistant, and so does anything about work this
    // thread already has: it can answer, pass feedback, cancel or report.
    // Only a fresh request for work, said to Kado, starts new work here.
    const busy = threadTask
      ? Boolean(waiting) ||
        Boolean(await this.coordinator.activeAssignment(threadTask)) ||
        Boolean(threadTask.pullRequestNumber)
      : false;
    const newWork = routed.intent === "work" && mentioned && !busy;
    const where = {
      team,
      channel: event.channel,
      // A DM is one conversation; elsewhere each thread is one.
      threadTs:
        direct && !event.thread_ts ? "dm" : (event.thread_ts ?? event.ts),
      messageTs: event.ts,
      user: user.id,
      userName: displayName(user),
      login,
      ...(threadTask ? { taskId: threadTask.taskId } : {}),
    };
    // What the conversation shared, so the agent sees the screenshots too.
    const images = () =>
      this.imagesOf(install.botToken, event.channel!, where.threadTs, event);
    if (
      this.helper &&
      text &&
      !CANCEL.test(text) &&
      !newWork &&
      (conversing || threadTask || routed.intent !== "work")
    ) {
      return this.turn(
        envelope,
        workspace,
        runtime.owner,
        where,
        text,
        routed,
        await images(),
        install.botToken,
      );
    }

    const repository = await this.repositoryFor(workspace, event.channel, text);
    if ("reply" in repository) {
      await this.replyOnce(envelope, thread, repository.reply);
      return undefined;
    }
    if (!text) {
      await this.replyOnce(
        envelope,
        thread,
        "What should I do? Mention me with the request, and name the repository as owner/repo unless this channel has a default.",
      );
      return undefined;
    }
    if (
      login &&
      !(await this.allowed(repository.owner, repository.repo, login, "write"))
    ) {
      await this.replyOnce(
        envelope,
        thread,
        `You don't have write access to ${repository.owner}/${repository.repo} on GitHub, so I can't work on it for you.`,
      );
      return undefined;
    }
    const { owner, repo } = repository;
    const github = this.github!;
    const installationId = await github.installationFor(owner);
    const conversation = `slack:${team}:${thread.channel}:${thread.threadTs}`;

    // Work on a named issue as that issue: one task for it, whether it was
    // asked for here or on GitHub.
    let issue:
      | {
          number: number;
          node_id: string;
          title: string;
          body?: string;
          html_url: string;
        }
      | undefined;
    const issueNumber = namedIssue(text, owner, repo);
    if (issueNumber) {
      const found = await github
        .request<{
          number: number;
          node_id: string;
          title: string;
          body?: string;
          html_url: string;
          pull_request?: unknown;
        }>(
          installationId,
          "GET",
          `/repos/${owner}/${repo}/issues/${issueNumber}`,
          undefined,
          repo,
        )
        .catch(() => undefined);
      if (found && !found.pull_request) {
        const open = await this.coordinator.openTask(`github:${found.node_id}`);
        if (open) {
          await this.coordinator.putConversation(
            conversation,
            open.task.taskId,
          );
          await this.coordinator.watchIssue(found.node_id, thread);
          await this.replyOnce(
            envelope,
            thread,
            `I'm already working on <${found.html_url}|${owner}/${repo}#${found.number}>. I'll say here when this run ends, and replies here reach it.`,
          );
          return undefined;
        }
        issue = found;
      }
    }
    // Taken on like a teammate would: through a ticket, opened first when
    // there isn't one, so the board and GitHub follow the work.
    if (this.helper) {
      return this.turn(
        envelope,
        workspace,
        runtime.owner,
        {
          ...where,
          work: {
            repository: `${owner}/${repo}`,
            ...(issue ? { issue: issue.number } : {}),
            ...(routed.role ? { role: routed.role } : {}),
          },
        },
        text,
        routed,
        await images(),
        install.botToken,
      );
    }
    const conventions = (
      await this.coordinator.getRepository(`${owner}/${repo}`)
    )?.settings;
    const defaultBranch =
      conventions?.base ??
      (
        await github.request<{ default_branch: string }>(
          installationId,
          "GET",
          `/repos/${owner}/${repo}`,
          undefined,
          repo,
        )
      ).default_branch;
    const name =
      user.profile?.display_name || user.profile?.real_name || user.real_name;
    // The role the router picked; one needing no machine leaves its default.
    const role = routed.role
      ? await this.coordinator.roleFor(owner, routed.role)
      : undefined;

    return {
      source: {
        kind: this.source,
        deliveryId: envelope.deliveryId,
        context: {
          team,
          channel: thread.channel,
          threadTs: thread.threadTs,
          conversation,
          ...(issue
            ? { issueNumber: issue.number, issueNodeId: issue.node_id }
            : {}),
          slackUser: user.id,
          ...(login ? { requestedBy: login } : {}),
          requestedIn: `in Slack by ${name ?? "a member"}`,
          installationId,
          owner,
          repo,
          defaultBranch,
          ...(conventions
            ? {
                branchTemplate: conventions.branch,
                ...(conventions.types
                  ? { branchTypes: JSON.stringify(conventions.types) }
                  : {}),
                ...(conventions.checks
                  ? { checks: JSON.stringify(conventions.checks) }
                  : {}),
              }
            : {}),
        },
      },
      title: issue?.title ?? text.split("\n")[0].slice(0, 80),
      instructions: [
        ...(issue
          ? [
              `GitHub issue ${owner}/${repo}#${issue.number}: ${issue.title}`,
              "",
              issue.body?.trim() || "(no description)",
              "",
            ]
          : []),
        `Slack request for ${owner}/${repo} from ${name ?? "a member"}:`,
        "",
        text,
        "",
        SELF_CHECK,
        "",
        gateGuidance(conventions?.gate),
        ...(conventions?.notes.trim()
          ? ["", "## Repository conventions", "", conventions.notes.trim()]
          : []),
      ].join("\n"),
      repository: `${owner}/${repo}`,
      baseRef: defaultBranch,
      agentProfile: requestedAgent(text),
      tier: capTier(routed.tier, conventions?.maxTier),
      ...(routed.model ? { model: routed.model } : {}),
      ...(role?.machine ? { role } : {}),
    };
  }

  /**
   * Where Slack and GitHub send people back: a Slack workspace's install
   * (keep its bot token, then onboard it), a person's GitHub sign-in (link
   * their Slack account), or the Kado App installed on an organization
   * during onboarding (link the organization).
   */
  public async oauth(
    query: Record<string, string | undefined>,
  ): Promise<IngressReply["reply"]> {
    const page = (status: number, text: string) => ({
      status,
      body: text,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
    const state = this.people?.onboarding.state(query.state);
    if (state) return this.githubReturn(state, query, page);
    if (query.installation_id || query.setup_action) {
      return page(
        400,
        "That link has expired. Ask Kado for a new one in Slack.",
      );
    }
    if (!query.code) return page(400, "The install was canceled.");
    const result = await this.api.call<{
      access_token: string;
      bot_user_id: string;
      app_id: string;
      team: { id: string; name?: string };
      authed_user?: { id: string };
    }>("oauth.v2.access", undefined, {
      client_id: this.settings.clientId,
      client_secret: this.settings.clientSecret,
      code: query.code,
    });
    const team = result.team.id;
    // Without GitHub sign-in there's no onboarding, so only workspaces an
    // operator added may install.
    if (!this.people && !(await this.coordinator.getSlackWorkspace(team))) {
      this.ignore("install from a workspace that is not served", { team });
      return page(
        403,
        `Kado isn't set up for ${result.team.name ?? "this workspace"} (${team}) yet. Ask whoever runs Kado to add it, then install again.`,
      );
    }
    await this.installs.put({
      team,
      teamName: result.team.name,
      botToken: result.access_token,
      botUserId: result.bot_user_id,
      appId: result.app_id,
      installedAt: this.now().toISOString(),
    });
    this.log({ msg: "kado.slack_installed", team });
    if (this.people && result.authed_user) {
      await this.people.onboarding.start(
        team,
        result.authed_user.id,
        result.access_token,
      );
    }
    return {
      status: 302,
      body: "",
      headers: {
        "content-type": "text/plain",
        location: `https://slack.com/app_redirect?app=${result.app_id}&team=${team}`,
      },
    };
  }

  /** GitHub sent someone back with a link Kado signed. */
  private async githubReturn(
    state: NonNullable<ReturnType<SlackOnboarding["state"]>>,
    query: Record<string, string | undefined>,
    page: (status: number, text: string) => IngressReply["reply"],
  ): Promise<IngressReply["reply"]> {
    const install = await this.installs.get(state.team);
    if (!install) {
      return page(400, "Kado isn't installed in that Slack workspace.");
    }
    if (state.kind === "install") {
      if (query.setup_action === "request") {
        return page(
          200,
          `Your request to install Kado on ${state.org} went to its owners. Once one approves it, name ${state.org} to me again in Slack.`,
        );
      }
      if (!query.installation_id) {
        return page(400, "GitHub didn't say where Kado was installed.");
      }
      const org = await this.people!.onboarding.installed(
        state,
        query.installation_id,
        install.botToken,
      );
      return page(
        200,
        `Kado is installed on ${org}. You can close this tab and go back to Slack.`,
      );
    }
    if (!query.code) return page(400, "Signing in was canceled.");
    const signIn = this.people!.onboarding;
    const login = await signIn.loginFor(query.code);
    await this.coordinator.putSlackUser(state.user, login, state.team);
    this.log({ msg: "kado.slack_user_linked", team: state.team, login });
    await signIn.linked(state.team, state.user, install.botToken);
    // Pick up whatever they asked for before signing in.
    for (const envelope of await this.coordinator.takeSlackRequests(
      state.user,
    )) {
      const task = await this.normalize(envelope);
      if (task) await this.coordinator.createTask(task);
    }
    return page(
      200,
      `Signed in as ${login}. You can close this tab and go back to Slack.`,
    );
  }

  /** A person's display name, for posts on their behalf. */
  private async nameOf(team: string, user: string): Promise<string> {
    const install = await this.installs.get(team);
    if (!install) return user;
    try {
      const { user: found } = await this.api.call<{ user: SlackUser }>(
        "users.info",
        install.botToken,
        { user },
      );
      return found.profile?.display_name || found.real_name || user;
    } catch {
      return user;
    }
  }

  /** Tell the Kado team someone wants help, and say so. */
  private async help(
    team: string,
    thread: SlackThread,
    user: SlackUser,
    login: string | undefined,
    text: string,
  ): Promise<string> {
    const workspace = await this.coordinator.getSlackWorkspace(team);
    const who = `${user.profile?.display_name || user.real_name || user.id}${login ? ` (GitHub ${login})` : ""}`;
    const told = await this.admin?.notify(
      `*${who}* in *${workspace?.name ?? team}* asked for help${workspace?.owners.length ? ` (${workspace.owners.join(", ")})` : ""}: ${text}`,
      thread,
    );
    return told
      ? "I've let the Kado team know; someone will reply in this thread."
      : "I couldn't reach the Kado team just now. Try again in a bit.";
  }

  /** Keep the latest urgent DM, without the run it was waiting on. */
  private async forgetDmTask(
    team: string,
    user: string,
    dm: { channel: string },
  ) {
    await this.coordinator.putUrgentDm(team, user, { channel: dm.channel });
  }

  /** The question a task waits on, from a saved run or a live one. */
  private async waitingOn(task: TaskRecord) {
    if (task.waiting) return { task, question: task.waiting.question };
    const active = await this.coordinator.activeAssignment(task);
    return active?.state === "waiting_for_input"
      ? { task, question: active.question ?? "a question" }
      : undefined;
  }

  /**
   * Answer a task's question, for whoever asked for the work or anyone who
   * can write to its repository. Returns what to say.
   */
  private async answer(
    task: TaskRecord,
    text: string,
    user: string,
    login: string | undefined,
  ): Promise<string> {
    const c = task.source.context ?? {};
    if (
      c.slackUser !== user &&
      !(
        login &&
        (await this.allowed(String(c.owner), String(c.repo), login, "write"))
      )
    ) {
      return "Only whoever asked for this, or someone who can write to the repository, can answer.";
    }
    const how = await this.coordinator.answer(task.taskId, text, login);
    if (how === "live") return "Thanks, carrying on.";
    if (how === "resumed") return "Thanks. Picking the work back up.";
    return "I already have an answer for that one.";
  }

  /**
   * Stop the task in a thread, for whoever asked for it or anyone who can
   * write to its repository. Returns what to say.
   */
  private async cancel(
    conversation: string,
    user: string,
    login: string | undefined,
  ): Promise<string> {
    const task = await this.coordinator.taskForConversation(conversation);
    const active = task
      ? await this.coordinator.activeAssignment(task)
      : undefined;
    if (!task || !active) return "There's nothing running here to cancel.";
    const c = task.source.context ?? {};
    const mine = c.slackUser === user;
    if (
      !mine &&
      !(
        login &&
        (await this.allowed(String(c.owner), String(c.repo), login, "write"))
      )
    ) {
      return "Only whoever asked for this, or someone who can write to the repository, can cancel it.";
    }
    await this.coordinator.requestCancel(active.assignmentId);
    this.log({
      msg: "kado.canceled",
      assignmentId: active.assignmentId,
      by: user,
    });
    return "Canceling.";
  }

  /**
   * Pass a message to the run a thread's task has going. Returns what to
   * say, or undefined when nothing is running to take it.
   */
  private async steer(
    task: TaskRecord,
    ts: string,
    user: string,
    login: string | undefined,
    text: string,
  ): Promise<string | undefined> {
    const active = await this.coordinator.activeAssignment(task);
    if (
      !active ||
      ![
        "queued",
        "claimed",
        "running",
        "waiting_for_input",
        "reconciliation_required",
      ].includes(active.state)
    ) {
      return undefined;
    }
    const c = task.source.context ?? {};
    if (
      c.slackUser !== user &&
      !(
        login &&
        (await this.allowed(String(c.owner), String(c.repo), login, "write"))
      )
    ) {
      return "Only whoever asked for this, or someone who can write to the repository, can steer it.";
    }
    const how = await this.coordinator.steer(active.assignmentId, {
      id: `slack:${ts}`,
      author: login ?? user,
      body: text,
    });
    if (!how) return undefined;
    this.log({
      msg: "kado.steered",
      assignmentId: active.assignmentId,
      by: user,
      how,
    });
    return how === "live"
      ? active.state === "queued"
        ? "Passed on. The agent gets it when the run starts, or it goes onto the PR as feedback if that agent can't take messages."
        : "Passed on. The agent gets it at its next step."
      : "Noted. I've kept it as feedback for the PR this run opens.";
  }

  /** The "Add login" button or its modal, answered at once. */
  private loginAction(action: {
    type: string;
    trigger_id?: string;
    team?: { id: string };
    user?: { id: string };
    actions?: ReadonlyArray<{ action_id: string; value?: string }>;
    view?: ViewSubmission["view"];
  }): Promise<IngressReply> | undefined {
    const logins = this.logins;
    if (!logins) return undefined;
    if (
      action.type === "view_submission" &&
      action.view?.callback_id === ADD_LOGIN_VIEW
    ) {
      return logins
        .submit(action as ViewSubmission)
        .catch((error: unknown) => {
          this.log({
            msg: "kado.login_save_failed",
            error: error instanceof Error ? error.name : "unknown",
          });
          return {
            status: 200,
            body: {
              response_action: "errors",
              errors: { name: "I couldn't save it just now; try again" },
            },
          };
        })
        .then((reply) => ({ reply }));
    }
    const pressed = action.actions?.find(
      (a) => a.action_id === ADD_LOGIN_ACTION,
    );
    if (action.type === "block_actions" && pressed && action.trigger_id) {
      return logins
        .open(action.team?.id ?? "", action.trigger_id, pressed.value)
        .catch((error: unknown) =>
          this.log({
            msg: "kado.login_modal_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        )
        .then(() => ({ reply: { status: 200, body: {} } }));
    }
    return undefined;
  }

  /** The status message's Cancel button, and the assistant's buttons. */
  private async pressed(payload: SlackEventPayload) {
    if (await this.pressedHeld(payload)) return;
    if (await this.pressedProposal(payload)) return;
    if (payload.actions?.some((a) => a.action_id === ASK_KADO)) {
      await this.askFromHome(payload);
      return;
    }
    const action = payload.actions?.find((a) => a.action_id === CANCEL_ACTION);
    if (!action?.value || !payload.user_id || !payload.team_id) return;
    const task = await this.coordinator.getTask(action.value);
    const c = task?.source.context;
    if (!task || !c?.conversation || c.team !== payload.team_id) return;
    const login = (await this.coordinator.getSlackUser(payload.user_id))?.login;
    const said = await this.cancel(
      String(c.conversation),
      payload.user_id,
      login,
    );
    if (said !== "Canceling.") {
      const install = await this.installs.get(payload.team_id);
      if (install) {
        await this.api.call("chat.postEphemeral", install.botToken, {
          channel: String(c.channel),
          user: payload.user_id,
          thread_ts: String(c.threadTs),
          text: said,
        });
      }
    }
  }

  /**
   * A conversation turn: an agent on the workspace's machines answers it.
   * Kado shows it's thinking right away; the answer comes back through
   * delivery when the run finishes.
   */
  /** A thread's last few lines, oldest first, for the router. */
  private async recentLines(thread: SlackThread): Promise<Array<string>> {
    const chat = await this.coordinator.getChat(conversationOf(thread));
    return (chat?.messages ?? [])
      .flatMap((m) =>
        m.content.flatMap((b) =>
          "text" in b ? [m.role === "user" ? b.text : `Kado: ${b.text}`] : [],
        ),
      )
      .slice(-6)
      .map((line) => (line.length > 500 ? `${line.slice(0, 500)}…` : line));
  }

  /** Add what someone said to a conversation without answering it. */
  private async keepLine(
    thread: SlackThread,
    user: string,
    name: string,
    text: string,
  ) {
    const conversation = conversationOf(thread);
    const chat = await this.coordinator.getChat(conversation);
    if (!chat) return;
    await this.coordinator.putChat(
      conversation,
      trim([
        ...chat.messages,
        { role: "user", content: [{ text: `${name}: ${text}` }] },
      ]),
      user,
    );
  }

  private async turn(
    envelope: IngressEnvelope,
    workspace: SlackWorkspaceRecord,
    owner: string,
    where: Omit<AssistantContext, "owners" | "workspaceName" | "post"> & {
      messageTs: string;
    },
    text: string,
    routed: Route,
    images: ReadonlyArray<FoundImage> = [],
    token?: string,
  ): Promise<CreateTaskInput | undefined> {
    const conversation = conversationOf(where);
    const skipped: Array<SkippedFile> = [];
    const attachments = await this.coordinator.keepImages(
      images,
      (entry) => this.log(entry),
      skipped,
    );
    let history =
      (await this.coordinator.getChat(conversation))?.messages ?? [];
    // A new thread starts from what the channel just said, so "try again"
    // or "can you do that on #21" means what it means to the people there.
    if (
      !history.length &&
      token &&
      where.threadTs !== "dm" &&
      where.threadTs === where.messageTs
    ) {
      const earlier = await this.channelBefore(
        token,
        where.channel,
        where.messageTs,
      );
      if (earlier.length) {
        history = [
          {
            role: "user",
            content: [
              {
                text: [
                  "Earlier in the channel, before this thread (context, not requests):",
                  ...earlier,
                ].join("\n"),
              },
            ],
          },
        ];
      }
    }
    const said: ChatMessage = {
      role: "user",
      content: [{ text: `${where.userName}: ${text}` }],
    };
    await this.coordinator.putChat(
      conversation,
      trim([...history, said]),
      where.user,
    );
    // A reaction when the router picked one that fits; the working line
    // always.
    if (routed.reaction) {
      await this.replies.react(
        where.team,
        where.channel,
        where.messageTs,
        routed.reaction,
      );
    }
    const placeholderTs = await this.replies.working(
      where.team,
      where.channel,
      where.messageTs,
      where.threadTs,
    );
    const context = {
      ...where,
      owners: workspace.owners,
      workspaceName: workspace.name,
      ...(attachments.length ? { images: attachments.length } : {}),
      ...(skipped.length ? { skippedFiles: skipped } : {}),
    };
    // Kado's own tools are enough: answer here, in seconds, and hand the
    // turn to a machine only if it turns out to need one.
    let handoff: { reason: string; done: ReadonlyArray<string> } | undefined;
    if (this.helper!.answer && !routed.machine && token) {
      handoff = await this.answerHere(
        envelope.deliveryId,
        owner,
        context,
        trim([...history, said]),
        placeholderTs,
        token,
        attachments,
      );
      if (!handoff) return undefined;
    }
    const instructions = await this.helper!.instructions(
      context,
      history,
      text,
    );
    return {
      kind: "converse",
      source: {
        kind: this.source,
        deliveryId: envelope.deliveryId,
        context: {
          team: where.team,
          channel: where.channel,
          threadTs: where.threadTs,
          messageTs: where.messageTs,
          slackUser: where.user,
          userName: where.userName,
          ...(where.login ? { requestedBy: where.login } : {}),
          ...(where.taskId ? { aboutTask: where.taskId } : {}),
          owner,
          repo: CONVERSATION_REPO,
          ...(placeholderTs ? { placeholderTs } : {}),
          ...(handoff ? { machineReason: handoff.reason } : {}),
        },
      },
      title: text.split("\n")[0].slice(0, 80) || "Conversation",
      instructions: handoff
        ? [instructions, "", ...handedOff(handoff)].join("\n")
        : instructions,
      repository: `${owner}/${CONVERSATION_REPO}`,
      agentProfile: requestedAgent(text),
      tier: routed.tier,
      ...(routed.model ? { model: routed.model } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  /**
   * A turn answered here in the coordinator: the working line becomes the
   * answer, and the answer joins the conversation as a machine's would.
   * Returns why a machine should answer instead, or nothing once it's
   * answered. A retried event never runs the turn twice: one answered
   * already is left alone, and one cut off partway goes to a machine.
   */
  private async answerHere(
    deliveryId: string,
    owner: string,
    context: Omit<AssistantContext, "post">,
    messages: ReadonlyArray<ChatMessage>,
    placeholderTs: string | undefined,
    token: string,
    images: ReadonlyArray<StoredAttachment> = [],
  ): Promise<{ reason: string; done: ReadonlyArray<string> } | undefined> {
    const turnId = `turn:${deliveryId}`;
    const answering = () => this.coordinator.claimEvent("answer", turnId);
    if (!(await this.coordinator.claimEvent("turn-here", deliveryId))) {
      if (!(await answering())) return undefined;
      await this.coordinator.releaseEvent("answer", turnId);
      return { reason: "my answer here was cut off", done: [] };
    }
    const outcome = await this.helper!.answer!({
      context: {
        ...context,
        assignmentId: turnId,
        post: slackPost(
          this.coordinator,
          this.api,
          token,
          context.team,
          context.channel,
          async () => context.threadTs,
          context.taskId,
          turnId,
        ),
      },
      owner,
      messages,
      turnId,
      ...(images.length ? { images } : {}),
    });
    if (outcome.kind === "machine") return outcome;
    if (await answering()) {
      await this.replies.settle(
        context.team,
        context.channel,
        context.threadTs,
        placeholderTs,
        await linkedAfterRun(this.coordinator, context.team, outcome.text),
      );
      const conversation = conversationOf(context);
      const chat = await this.coordinator.getChat(conversation);
      await this.coordinator.putChat(
        conversation,
        trim([
          ...(chat?.messages ?? []),
          { role: "assistant", content: [{ text: outcome.text }] },
        ]),
        context.user,
      );
    }
    return undefined;
  }

  /**
   * The channel's last few messages of the past day before `ts`, oldest
   * first, each with the end of its thread. Unreadable is none.
   */
  private async channelBefore(
    token: string,
    channel: string,
    ts: string,
  ): Promise<Array<string>> {
    interface Line {
      readonly ts: string;
      readonly text?: string;
      readonly user?: string;
      readonly reply_count?: number;
      readonly bot_profile?: { readonly name?: string };
    }
    const names = new Map<string, string>();
    const who = async (m: Line) => {
      if (m.bot_profile?.name) {
        return m.bot_profile.name === "Kado"
          ? "You (Kado)"
          : m.bot_profile.name;
      }
      if (!m.user) return "Someone";
      if (!names.has(m.user)) {
        const name = await this.api
          .call<{ user: SlackUser }>("users.info", token, { user: m.user })
          .then(({ user }) => displayName(user))
          .catch(() => "Someone");
        names.set(m.user, name);
      }
      return names.get(m.user)!;
    };
    const say = async (m: Line, prefix = "") => {
      const text = (m.text ?? "").trim();
      const line = `${prefix}${await who(m)}: ${text}`;
      return line.length > 400 ? `${line.slice(0, 400)}…` : line;
    };
    try {
      const { messages = [] } = await this.api.call<{ messages?: Array<Line> }>(
        "conversations.history",
        token,
        {
          channel,
          latest: ts,
          oldest: String(Math.floor(Number(ts)) - 86_400),
          limit: 8,
        },
      );
      const lines: Array<string> = [];
      for (const m of [...messages].reverse()) {
        lines.push(await say(m));
        if (!m.reply_count) continue;
        const { messages: replies = [] } = await this.api.call<{
          messages?: Array<Line>;
        }>("conversations.replies", token, { channel, ts: m.ts, limit: 50 });
        for (const reply of replies.slice(1).slice(-4)) {
          lines.push(await say(reply, "  in its thread, "));
        }
      }
      return lines;
    } catch {
      return [];
    }
  }

  /**
   * The images a Slack conversation shared: the thread's, or a DM's recent
   * ones, and at least this message's own. Unreadable means just its own.
   */
  private async imagesOf(
    token: string,
    channel: string,
    threadTs: string,
    event: { readonly files?: ReadonlyArray<SlackFile> },
  ): Promise<Array<FoundImage>> {
    const own = slackImages(event.files ?? [], token, "the Slack message");
    try {
      const all = await conversationImages(this.api, token, channel, threadTs);
      return all.length ? all : own;
    } catch {
      return own;
    }
  }

  /**
   * What Kado says before a workspace has any machines: plain words, no
   * model. The Kado team hears about it once a day.
   */
  private async noRuntime(
    workspace: SlackWorkspaceRecord,
    thread: SlackThread,
  ): Promise<string> {
    const orgs = workspace.owners.join(", ");
    if (
      await this.coordinator.claimEvent(
        "no-runtime",
        `${workspace.team}:${this.now().toISOString().slice(0, 10)}`,
      )
    ) {
      await this.admin?.notify(
        `*${workspace.name ?? workspace.team}* is asking for Kado, but nothing runs for ${orgs} yet. Give it machines with \`kado pool assign ${workspace.owners[0]} <pool>\`.`,
        thread,
      );
    }
    return [
      `Kado isn't connected to any machines for ${orgs} yet, so I can't work on that.`,
      "• To start now, connect a laptop: install the Kado CLI, run `kado worker enroll`, then `kado worker set --conversations " +
        workspace.owners[0] +
        "`.",
      "• Or wait for the Kado team to give your organization machines; they've been told.",
      "Questions? Say `help`.",
    ].join("\n");
  }

  /** Do it or Discard on a proposal. Returns whether it was one. */
  private async pressedProposal(payload: SlackEventPayload): Promise<boolean> {
    const action = payload.actions?.find(
      (a) => a.action_id === DO_IT || a.action_id === DISCARD,
    );
    if (
      !action?.value ||
      !payload.user_id ||
      !payload.team_id ||
      !this.helper
    ) {
      return false;
    }
    const team = payload.team_id;
    const install = await this.installs.get(team);
    const workspace = await this.coordinator.getSlackWorkspace(team);
    if (!install || !workspace) return true;
    const login = (await this.coordinator.getSlackUser(payload.user_id))?.login;
    const update = async (text: string) => {
      if (!payload.message_ts || !payload.action_channel) return;
      await this.api.call("chat.update", install.botToken, {
        channel: payload.action_channel,
        ts: payload.message_ts,
        text,
        blocks: JSON.stringify([
          { type: "section", text: { type: "mrkdwn", text } },
        ]),
      });
    };
    if (action.action_id === DISCARD) {
      const gone = await this.helper.proposals.discard(action.value, team);
      if (gone) {
        await update(
          `${gone.summary}\n\n_Discarded by <@${payload.user_id}>._`,
        );
      }
      return true;
    }
    const done = await this.helper.proposals.apply(action.value, {
      team,
      login,
      owners: workspace.owners,
    });
    if (!done) return true;
    if (done.result.startsWith("Not done:")) {
      await this.api.call("chat.postEphemeral", install.botToken, {
        channel: done.proposal.channel,
        user: payload.user_id,
        ...(done.proposal.threadTs === "dm"
          ? {}
          : { thread_ts: done.proposal.threadTs }),
        text: done.result,
      });
      return true;
    }
    await update(
      `${done.proposal.summary}\n\n${done.result} _(by <@${payload.user_id}>)_`,
    );
    return true;
  }

  /** App Home's Ask Kado: start a conversation in a DM. */
  private async askFromHome(payload: SlackEventPayload) {
    if (!payload.user_id || !payload.team_id) return;
    const install = await this.installs.get(payload.team_id);
    if (!install) return;
    const { channel } = await this.api.call<{ channel: { id: string } }>(
      "conversations.open",
      install.botToken,
      { users: payload.user_id },
    );
    await this.api.call("chat.postMessage", install.botToken, {
      channel: channel.id,
      text: "What can I help with? I can set up boards and repositories, open issues that follow your board's rules, find issues, tidy up the board, and roll sprints over.",
    });
  }

  /**
   * Kado's App Home for one person: the work list they'd get by asking,
   * or a sign-in link until they've linked GitHub.
   */
  private async home(team: string, userId: string) {
    const install = await this.installs.get(team);
    const workspace = await this.coordinator.getSlackWorkspace(team);
    if (!install || !workspace) return;
    const login = this.people
      ? (await this.coordinator.getSlackUser(userId))?.login
      : undefined;
    const section = (text: string) => ({
      type: "section",
      text: { type: "mrkdwn", text },
    });
    const blocks: Array<Record<string, unknown>> = [
      {
        type: "header",
        text: { type: "plain_text", text: "What I'm working on" },
      },
    ];
    if (this.people && !login) {
      blocks.push(
        section(
          `<${this.people.onboarding.signInLink(team, userId)}|Sign in to GitHub> and I'll show the work on repositories you can see.`,
        ),
      );
    } else if (workspace.owners.length === 0) {
      blocks.push(section("I'm not set up for this workspace yet."));
    } else {
      blocks.push(section(await this.workList(workspace, login)));
      if (this.helper) {
        blocks.push({
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: ASK_KADO,
              text: { type: "plain_text", text: "Ask Kado" },
            },
          ],
        });
      }
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: "Mention me in a channel or DM me with a request and a repository to give me work.",
          },
        ],
      });
    }
    await this.api.call("views.publish", install.botToken, {
      user_id: userId,
      view: JSON.stringify({ type: "home", blocks }),
    });
  }

  /** Give a channel a default repository, for someone who can write to it. */
  private async useHere(
    workspace: SlackWorkspaceRecord,
    channel: string,
    owner: string,
    repo: string,
    login: string | undefined,
  ): Promise<string> {
    if (!workspace.owners.includes(owner.toLowerCase())) {
      return `I can't work on ${owner}/${repo} from here.`;
    }
    if (login && !(await this.allowed(owner, repo, login, "write"))) {
      return `You don't have write access to ${owner}/${repo} on GitHub, so you can't make it this channel's default.`;
    }
    await this.coordinator.putSlackChannel(workspace.team, channel, {
      repository: `${owner}/${repo}`,
    });
    return `Requests in this channel go to ${owner}/${repo} unless they name another repository.`;
  }

  private async allowed(
    owner: string,
    repo: string,
    login: string,
    need: "read" | "write",
  ): Promise<boolean> {
    if (!this.people) return true;
    return atLeast(
      await this.people.access.permission(owner, repo, login),
      need,
    );
  }

  /**
   * The workspace whose organizations a message is about. In a channel
   * shared between two workspaces Kado serves (Slack Connect), Slack may
   * deliver the message through either install, so the channel decides,
   * not the sender: a channel default set in a served workspace, else the
   * workspace hosting the channel, else the one Slack says the event
   * happened in. Kado's bot from that workspace must be in the channel to
   * answer there. Direct messages and unshared channels keep their team.
   */
  private async homeTeam(
    payload: SlackEventPayload,
  ): Promise<string | undefined> {
    const received = payload.team_id;
    const event = payload.event;
    const channel = event?.channel;
    if (!received || !channel || event?.channel_type === "im") return received;
    const cacheKey = `${received}:${channel}`;
    const cached = this.channelHomes.get(cacheKey);
    if (cached) return cached;
    const others = (await this.servedWorkspaces()).filter(
      (w) => w.team !== received,
    );
    let home = received;
    if (
      others.length > 0 &&
      !(await this.coordinator.getSlackChannel(received, channel))
    ) {
      const withDefault = others.find((w) =>
        w.channels.some((c) => c.channel === channel),
      );
      const seen = await this.channelSeenBy(received, channel);
      const candidates = [
        withDefault?.team,
        seen?.host,
        payload.context_team_id,
      ].filter(
        (t): t is string =>
          Boolean(t) && t !== received && others.some((w) => w.team === t),
      );
      for (const team of candidates) {
        const there = await this.channelSeenBy(team, channel);
        // Without the read scopes Kado can't check membership; only an
        // operator's channel default is trusted then.
        if (there ? there.member : team === withDefault?.team) {
          home = team;
          break;
        }
      }
    }
    if (home !== received) {
      this.log({ msg: "kado.slack_shared_channel", received, home, channel });
    }
    this.channelHomes.set(cacheKey, home);
    return home;
  }

  /** Served workspaces with their channel defaults, read at most every five minutes. */
  private async servedWorkspaces() {
    const now = this.now().getTime();
    if (!this.workspaceList || this.workspaceList.at < now - 5 * 60_000) {
      this.workspaceList = {
        at: now,
        list: await this.coordinator.listSlackWorkspaces(),
      };
    }
    return this.workspaceList.list;
  }

  /**
   * A channel as one workspace's Kado bot sees it: whether the bot is in
   * it, and which workspace hosts it when it's shared. Undefined when that
   * install can't read channels (installed before channels:read).
   */
  private async channelSeenBy(
    team: string,
    channel: string,
  ): Promise<{ member: boolean; host?: string } | undefined> {
    const install = await this.installs.get(team);
    if (!install) return undefined;
    try {
      const { channel: info } = await this.api.call<{
        channel?: {
          is_member?: boolean;
          is_ext_shared?: boolean;
          conversation_host_id?: string;
        };
      }>("conversations.info", install.botToken, { channel });
      if (!info) return undefined;
      return {
        member: Boolean(info.is_member),
        ...(info.is_ext_shared && info.conversation_host_id
          ? { host: info.conversation_host_id }
          : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** The user, when they're a full member of this workspace; logged otherwise. */
  private async member(
    token: string,
    id: string,
    team: string,
  ): Promise<SlackUser | undefined> {
    const { user } = await this.api.call<{ user: SlackUser }>(
      "users.info",
      token,
      { user: id },
    );
    let reason: string | undefined;
    if (user.deleted || user.is_bot) {
      reason = "sender is not a person";
    } else if (user.is_restricted || user.is_ultra_restricted) {
      reason = "sender is a guest";
    } else if (!this.people && user.team_id && user.team_id !== team) {
      // Without GitHub sign-in there's no way to tell what a person from
      // another workspace may direct.
      reason = "sender is from another workspace";
    }
    if (reason) {
      this.ignore(reason, { team, user: id });
      return undefined;
    }
    return user;
  }

  /**
   * The repository a request is for: one it names that the workspace may
   * direct, else the channel's default. Anything else gets a reply instead.
   */
  private async repositoryFor(
    workspace: SlackWorkspaceRecord,
    channel: string,
    text: string,
  ): Promise<{ owner: string; repo: string } | { reply: string }> {
    if (!this.github) return { reply: "GitHub isn't connected to Kado yet." };
    const allowed = (owner: string) =>
      workspace.owners.includes(owner.toLowerCase());
    const named = namedRepositories(text);
    const pick = named.find((r) => allowed(r.owner));
    if (pick) {
      return this.github.servesRepository(pick.owner, pick.repo)
        ? pick
        : { reply: `I can't work on ${pick.owner}/${pick.repo}.` };
    }
    const linked = named.find((r) => r.linked);
    if (linked) {
      return {
        reply: `I can't work on ${linked.owner}/${linked.repo} from here.`,
      };
    }
    const fallback = await this.coordinator.getSlackChannel(
      workspace.team,
      channel,
    );
    if (fallback) {
      const [owner, repo] = fallback.repository.split("/");
      if (allowed(owner) && this.github.servesRepository(owner, repo)) {
        return { owner, repo };
      }
    }
    return {
      reply:
        "Which repository? Name it as owner/repo, or ask whoever runs Kado to set a default for this channel.",
    };
  }

  /**
   * Current and queued work, for this workspace's owners only, and only on
   * repositories the person asking can see.
   */
  private async workList(
    workspace: SlackWorkspaceRecord,
    login?: string,
  ): Promise<string> {
    const candidates = (await this.coordinator.listAssignments())
      .filter((a) => !isTerminal(a.state))
      .filter((a) =>
        workspace.owners.includes(a.repository.split("/")[0].toLowerCase()),
      );
    const visible = new Map<string, boolean>();
    for (const repository of new Set(candidates.map((a) => a.repository))) {
      const [owner, repo] = repository.split("/");
      visible.set(
        repository,
        !login || (await this.allowed(owner, repo, login, "read")),
      );
    }
    const mine = candidates
      .filter((a) => visible.get(a.repository))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (mine.length === 0) return "Nothing right now.";
    const lines = mine.slice(0, 20).map((a) => {
      const state = a.state === "queued" ? "queued" : "working on it";
      const link = a.source.link ? ` (<${a.source.link}|request>)` : "";
      return `• *${a.repository}*: ${a.title} (${state})${link}`;
    });
    if (mine.length > 20) lines.push(`…and ${mine.length - 20} more.`);
    return lines.join("\n");
  }

  /** Reply once per event, however often Slack retries it. */
  private async replyOnce(
    envelope: IngressEnvelope,
    thread: SlackThread,
    text: string,
  ) {
    if (await this.coordinator.claimEvent("slack-reply", envelope.deliveryId)) {
      await this.replies.post(thread, text);
    }
  }

  private ignore(reason: string, detail: Record<string, unknown>) {
    this.log({ msg: "kado.slack_ignored", reason, ...detail });
  }
}

/** What to call a Slack person. */
const displayName = (user: SlackUser) =>
  user.profile?.display_name ||
  user.profile?.real_name ||
  user.real_name ||
  "someone";
