import { normalize } from "./intake/normalize";
import type { SlackOnboarding } from "./onboarding";
import type { RepositoryAccess } from "../github/oauth";
import type { Proposals } from "../assistant/proposals";
import type { ModelFor } from "../models/metered";
import type { RoleDefinition } from "@kado/protocol";
import type { AssistantContext } from "../assistant/assistant";
import type { ChatMessage } from "../assistant/model";
import type { StoredAttachment, CreateTaskInput } from "../coordinator";
import type { TurnOutcome } from "../assistant/turn";
import type {
  Integration,
  IncomingRequest,
  IngressEnvelope,
  IngressReply,
} from "../ingress";
import type { SlackContext, SlackOptions } from "./intake/context";
import { SLACK_SOURCE, slackContext } from "./intake/context";
import type { SlackLogins } from "./logins";
import type { HeldActions } from "../guard/held";
import { verifySlackSignature } from "./api";
import { verifyBody } from "./intake/verify";
import { oauth } from "./intake/oauth";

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

export { CONVERSATION_REPO } from "./intake/conversation/turn";

export { namedIssue, namedRepositories, withoutKado } from "./intake/text";

/**
 * Slack through the Kado app. Members (not guests, not people from other
 * workspaces in a shared channel) of a workspace Kado serves can mention
 * it or DM it with a request, for the GitHub owners that workspace may
 * direct and no others.
 */
export class SlackIntegration implements Integration {
  public readonly source = SLACK_SOURCE;
  /** Slack wants a 200, quickly; the work happens from the queue. */
  public readonly acknowledge = 200;
  private readonly ctx: SlackContext;
  public constructor(...options: SlackOptions) {
    this.ctx = slackContext(options);
  }
  /** Let people add QA logins from an "Add login" button. */
  public withLogins(logins: SlackLogins | undefined): this {
    this.ctx.logins = logins;

    return this;
  }

  /** Allow and Deny on what the guard held. */
  public withHeld(held: Pick<HeldActions, "decide"> | undefined): this {
    this.ctx.held = held;

    return this;
  }

  public verify(
    request: IncomingRequest,
  ): Promise<IngressEnvelope | IngressReply> {
    verifySlackSignature(
      this.ctx.settings.signingSecret,
      request.headers,
      request.body,
      this.ctx.now().getTime() / 1000,
    );

    return verifyBody(this.ctx, request);
  }
  public async normalize(
    envelope: IngressEnvelope,
  ): Promise<CreateTaskInput | undefined> {
    return normalize(this.ctx, envelope);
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
    return oauth(this.ctx, query, (envelope) => this.normalize(envelope));
  }
}
