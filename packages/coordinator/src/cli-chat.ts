import { TURN_MARGIN_MS } from "./assistant/turn";
import type { Proposals } from "./assistant/proposals";
import type { ChatTurnDeps } from "./conversation/turns/assistant";
import { isMember, MAX_MESSAGE } from "./conversation/turns/assistant";
import { cliTurn } from "./conversation/turns/cli";
import { CoordinatorError } from "./errors";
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
  /** Who is asking: a terminal, or an MCP client, which gets fewer tools. */
  readonly surface?: "cli" | "mcp";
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

export interface CliChatDeps extends ChatTurnDeps {
  readonly orgs: {
    list(): Promise<
      ReadonlyArray<{ readonly id: string; readonly name?: string }>
    >;
    resolve(ref: string): Promise<KadoOrgScope>;
  };
  readonly proposals: Pick<Proposals, "apply">;
}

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

  /** The Kado orgs this person belongs to. */
  public async orgsOf(login: string): Promise<Array<CliChatOrg>> {
    const found: Array<CliChatOrg> = [];

    for (const { id } of await this.deps.orgs.list()) {
      const scope = await this.deps.orgs.resolve(id);
      const member = await isMember(this.deps, scope, login);
      found.push(
        ...(member
          ? [{ id: scope.id, name: scope.name, githubOrgs: scope.githubOrgs }]
          : []),
      );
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

    if (!(await isMember(this.deps, scope, login))) {
      throw new CoordinatorError(
        "forbidden",
        `${login} isn't a member of ${scope.name}; Kado talks only to the org's own people`,
      );
    }

    const message = request.message?.trim();

    if (message && message.length > MAX_MESSAGE) {
      throw new CoordinatorError("bad_request", "that message is too long");
    }

    return cliTurn(this.deps, { scope, login }, { ...request, message });
  }
}
