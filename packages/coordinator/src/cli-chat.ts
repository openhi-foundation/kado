import type { OrgRoleCheck } from "./access";
import type { AssistantContext } from "./assistant/assistant";
import { trim } from "./assistant/assistant";
import type { ChatMessage } from "./assistant/model";
import { DO_IT, type Proposals } from "./assistant/proposals";
import { TURN_MARGIN_MS, type TurnOutcome } from "./assistant/turn";
import { CoordinatorError } from "./errors";
import { newId } from "./ids";
import type { KadoOrgScope } from "./kado-orgs";

/** A Kado org as `kado chat` lists it for the person asking. */
export interface CliChatOrg {
  readonly id: string;
  readonly name: string;
  /** Its GitHub organizations, by login. */
  readonly githubOrgs: ReadonlyArray<string>;
}

/** What one message to `kado chat` asks for. */
export interface CliChatRequest {
  /** What the person said; absent when only confirming. */
  readonly message?: string;
  /** The Kado org to talk for, by id; the CLI picks it, never Kado. */
  readonly org: string;
  /** Carry on a conversation this person started. */
  readonly conversationId?: string;
  /** Proposals from an earlier reply to carry out now. */
  readonly confirm?: ReadonlyArray<string>;
}

/** What Kado would do, once the person says yes. */
export interface PendingAction {
  readonly id: string;
  readonly summary: string;
}

/** What Kado did while answering, with the links it returned. */
export interface TakenAction {
  readonly tool: string;
  readonly links: ReadonlyArray<string>;
  /** It ran out of time and may or may not have gone through. */
  readonly maybe?: boolean;
}

export interface CliChatReply {
  readonly conversationId: string;
  readonly org: { readonly id: string; readonly name: string };
  readonly reply: string;
  readonly actions: ReadonlyArray<TakenAction>;
  /** Held for a yes: carry out with `confirm`. */
  readonly pending: ReadonlyArray<PendingAction>;
}

export interface CliChatDeps {
  readonly chats: {
    getChat(
      conversation: string,
    ): Promise<
      | { messages: Array<ChatMessage>; startedBy: string; org?: string }
      | undefined
    >;
    putChat(
      conversation: string,
      messages: ReadonlyArray<ChatMessage>,
      user: string,
      org?: string,
    ): Promise<void>;
  };
  readonly orgs: {
    list(): Promise<
      ReadonlyArray<{ readonly id: string; readonly name?: string }>
    >;
    resolve(ref: string): Promise<KadoOrgScope>;
  };
  /** A person's standing in a GitHub organization: the membership check Slack uses. */
  readonly role: OrgRoleCheck;
  /** Answers a turn with the same assistant, tools and rules as a Slack DM. */
  readonly answer: (args: {
    readonly context: AssistantContext;
    readonly owner: string;
    readonly messages: ReadonlyArray<ChatMessage>;
    readonly turnId: string;
    readonly role?: string;
  }) => Promise<TurnOutcome>;
  readonly proposals: Pick<Proposals, "apply">;
}

const MAX_MESSAGE = 20_000;

/** Where one person's terminal conversations are kept, apart from everyone else's. */
const conversationKey = (login: string, id: string) =>
  `cli:${login.toLowerCase()}:${id}`;

/** API Gateway ends a request at 29 seconds, whatever the function does. */
export const API_GATEWAY_MAX_MS = 29_000;

/**
 * How long a terminal chat turn runs before it stops and answers with what
 * it did. With the grace a tool that changes something gets, and saving the
 * conversation, it ends well inside API Gateway's limit.
 */
export const CHAT_TURN_MS = 22_000;

/**
 * The function deadline to give a terminal chat turn: it keeps back
 * TURN_MARGIN_MS, so the turn itself gets CHAT_TURN_MS.
 */
export const chatDeadline = (now: number = Date.now()) =>
  now + CHAT_TURN_MS + TURN_MARGIN_MS;

/**
 * `kado chat`: a conversation with Kado from a terminal. The same
 * assistant as a Slack DM, asked as the person signed in, in an org they
 * belong to. What needs a yes is held until they give it.
 */
export class CliChat {
  public constructor(private readonly deps: CliChatDeps) {}

  /** Whether a person belongs to a Kado org: a member of one of its GitHub organizations. */
  private async isMember(scope: KadoOrgScope, login: string) {
    for (const owner of scope.githubOrgs) {
      if ((await this.deps.role(owner, login)) !== "none") return true;
    }
    return false;
  }

  /** The Kado orgs this person belongs to. */
  public async orgsOf(login: string): Promise<Array<CliChatOrg>> {
    const found: Array<CliChatOrg> = [];
    for (const { id } of await this.deps.orgs.list()) {
      const scope = await this.deps.orgs.resolve(id);
      if (!(await this.isMember(scope, login))) continue;
      found.push({
        id: scope.id,
        name: scope.name,
        githubOrgs: scope.githubOrgs,
      });
    }
    return found;
  }

  /** A Kado org by id, GitHub login or display name. */
  private async scopeOf(ref: string): Promise<KadoOrgScope> {
    const wanted = ref.trim().toLowerCase();
    const all = await this.deps.orgs.list();
    const named =
      all.find((o) => o.id.toLowerCase() === wanted) ??
      all.find((o) => o.name?.trim().toLowerCase() === wanted);
    return this.deps.orgs.resolve(named?.id ?? ref);
  }

  public async chat(
    login: string,
    request: CliChatRequest,
  ): Promise<CliChatReply> {
    const scope = await this.scopeOf(request.org);
    if (!(await this.isMember(scope, login))) {
      throw new CoordinatorError(
        "forbidden",
        `${login} isn't a member of ${scope.name}; Kado talks only to the org's own people`,
      );
    }
    const message = request.message?.trim();
    if (message && message.length > MAX_MESSAGE) {
      throw new CoordinatorError("bad_request", "that message is too long");
    }
    const conversationId = request.conversationId ?? newId("cht");
    const conversation = conversationKey(login, conversationId);
    const chat = await this.deps.chats.getChat(conversation);
    if (request.conversationId && !chat) {
      throw new CoordinatorError(
        "not_found",
        `no conversation ${request.conversationId} of yours; it may have ended`,
      );
    }
    if (chat?.org && chat.org !== scope.id) {
      throw new CoordinatorError(
        "bad_request",
        `that conversation is in another org (${chat.org}); start a new one for ${scope.name}`,
      );
    }
    const posted: Array<{ text: string; blocks?: ReadonlyArray<unknown> }> = [];
    const context: AssistantContext = {
      team: scope.slackTeam ?? "",
      channel: `cli:${login.toLowerCase()}`,
      threadTs: conversationId,
      user: `cli:${login.toLowerCase()}`,
      userName: login,
      login,
      owners: scope.githubOrgs,
      workspaceName: scope.name,
      surface: "cli",
      post: async (text, blocks) => {
        posted.push({ text, ...(blocks ? { blocks } : {}) });
      },
    };
    const org = { id: scope.id, name: scope.name };
    const history = chat?.messages ?? [];

    // A yes to what an earlier reply held.
    if (request.confirm?.length) {
      const lines: Array<string> = [];
      for (const id of request.confirm ?? []) {
        const done = await this.deps.proposals.apply(id, {
          team: context.team,
          login,
          owners: context.owners,
          channel: context.channel,
        });
        lines.push(done ? done.result : `${id} is gone already.`);
      }
      const reply = lines.join("\n");
      await this.deps.chats.putChat(
        conversation,
        trim([
          ...history,
          {
            role: "user",
            content: [{ text: "(confirmed what you proposed)" }],
          },
          { role: "assistant", content: [{ text: reply }] },
        ]),
        login,
        scope.id,
      );
      return { conversationId, org, reply, actions: [], pending: [] };
    }

    if (!message) {
      throw new CoordinatorError("bad_request", "say what you want to ask");
    }
    const messages: Array<ChatMessage> = [
      ...history,
      { role: "user", content: [{ text: `@${login}: ${message}` }] },
    ];
    const turnId = newId("trn");
    const outcome = await this.deps.answer({
      context: { ...context, assignmentId: turnId },
      owner: scope.githubOrgs[0] ?? scope.id,
      messages,
      turnId,
    });
    const reply =
      outcome.kind === "answered"
        ? outcome.text
        : `That needs a machine with a checkout of the code (${outcome.reason}), which a terminal conversation can't start. Ask Kado in Slack or on the GitHub issue instead.`;
    const pending = pendingOf(posted);
    await this.deps.chats.putChat(
      conversation,
      trim([...messages, { role: "assistant", content: [{ text: reply }] }]),
      login,
      scope.id,
    );
    return {
      conversationId,
      org,
      reply,
      actions:
        outcome.kind === "answered"
          ? (outcome.acted ?? []).map((a) => ({
              tool: a.tool,
              links: a.what,
              ...(a.maybe ? { maybe: true } : {}),
            }))
          : [],
      pending,
    };
  }
}

/** The proposals a turn made: each post with a Do it button, its summary and id. */
const pendingOf = (
  posted: ReadonlyArray<{ text: string; blocks?: ReadonlyArray<unknown> }>,
): Array<PendingAction> =>
  posted.flatMap(({ text, blocks }) => {
    const buttons = (blocks ?? []).flatMap((block) =>
      (
        (block as { elements?: Array<{ action_id?: string; value?: string }> })
          .elements ?? []
      ).filter((e) => e.action_id === DO_IT && e.value),
    );
    return buttons.map((b) => ({ id: String(b.value), summary: text }));
  });
