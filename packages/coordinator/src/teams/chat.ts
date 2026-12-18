import type { Proposals } from "../assistant/proposals";
import type { ChatTurnDeps } from "../conversation/turns/assistant";
import { isMember } from "../conversation/turns/assistant";
import { teamsTurn } from "../conversation/turns/teams";
import type { KadoOrgScope } from "../kado-orgs";
import { errorMessage } from "../substrate/utils/strings";
import { tenantOf, vetServiceUrl } from "./activity";
import type {
  TeamsActivity,
  TeamsConversationRef,
  TeamsMessage,
} from "./activity";
import type { TeamsDirectory } from "./directory";
import { TeamsBlocked } from "./outbound";
import type { TeamsOutbound } from "./outbound";

/** How a request ended, for the host's logs and for specs. */
export type TeamsResult =
  | { readonly kind: "ignored" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "answered" }
  | { readonly kind: "applied" | "rejected" | "decided" | "canceled" };

/** Hosts may return a workflow record or no receipt; only rejection signals failure. */
interface TeamsDecisions<Receipt = unknown> {
  /** Whether the run belongs to this org. */
  owns(key: string, org: KadoOrgScope): Promise<boolean>;
  /**
   * The run this conversation's card waits on and the outcomes it takes,
   * so a spoken "needs-work: tests" is recorded as on GitHub.
   */
  pending(
    scope: KadoOrgScope,
    conversation: string,
  ): Promise<
    | { readonly key: string; readonly outcomes: ReadonlyArray<string> }
    | undefined
  >;
  /**
   * Whether this person may decide the run, as the workflow's decision
   * role allows (as `WorkflowCards.decide` and the Slack path check).
   * Belonging to the org isn't enough when the step names a role.
   */
  mayDecide(key: string, login: string): Promise<boolean>;
  decide(
    key: string,
    outcome: string,
    feedback: string | undefined,
    actor: string,
  ): Promise<Receipt>;
}

export interface TeamsChatDeps extends ChatTurnDeps {
  readonly directory: TeamsDirectory;
  readonly outbound: TeamsOutbound;
  readonly orgs: { resolve(ref: string): Promise<KadoOrgScope> };
  readonly proposals: Pick<Proposals, "apply" | "discard">;
  /** Stopping work from this conversation, as `cancel` does on GitHub and Slack. */
  readonly control: {
    cancel(args: {
      readonly scope: KadoOrgScope;
      readonly login: string;
      readonly conversation: string;
    }): Promise<"stopped" | "nothing" | "forbidden">;
  };
  /** Workflow runs waiting at a decision; absent, Teams can't decide them. */
  readonly decisions?: TeamsDecisions;
}

const unlinked = {
  reason: "Your Teams account isn't linked to a Kado user in this org.",
};

const teamsDestination = (
  activity: TeamsActivity,
  conversationId: string,
  tenantId: string,
) => {
  const to: TeamsConversationRef = { conversationId, tenantId };

  const target = activity.serviceUrl
    ? { ...to, serviceUrl: activity.serviceUrl }
    : to;

  return activity.id ? { ...target, replyToId: activity.id } : target;
};

/**
 * Kado in Microsoft Teams: chat and starting work in channels and DMs,
 * and approving or rejecting what Kado proposes. The same assistant as a
 * Slack DM, for people an admin mapped; the coordinator knows nothing of
 * Teams beyond this connector. Nothing changes until someone presses
 * Approve, and that must be the person the proposal was made for.
 */
export class TeamsChat {
  public constructor(private readonly deps: TeamsChatDeps) {}

  public async handle(activity: TeamsActivity): Promise<TeamsResult> {
    if (activity.type !== "message") {
      return { kind: "ignored" };
    }

    const conversationId = activity.conversation?.id;
    const tenantId = tenantOf(activity);

    if (!conversationId || !tenantId) {
      return { kind: "refused", reason: "no tenant or conversation" };
    }

    return this.vetAndRoute(
      activity,
      teamsDestination(activity, conversationId, tenantId),
    );
  }

  private async vetAndRoute(
    activity: TeamsActivity,
    to: TeamsConversationRef,
  ): Promise<TeamsResult> {
    if (to.serviceUrl) {
      // Never answer to a host Microsoft doesn't run, not even to refuse.
      try {
        await vetServiceUrl(to.serviceUrl);
      } catch (error) {
        return { kind: "refused", reason: errorMessage(error) };
      }
    }

    return this.route(activity, to);
  }

  private async send(to: TeamsConversationRef, message: TeamsMessage) {
    try {
      await this.deps.outbound.send(to, message);

      return true;
    } catch (error) {
      if (!(error instanceof TeamsBlocked)) {
        throw error;
      }

      return false;
    }
  }

  private async route(
    activity: TeamsActivity,
    to: TeamsConversationRef,
  ): Promise<TeamsResult> {
    const tenant = to.tenantId;
    const say = (message: TeamsMessage) => this.send(to, message);

    const actor = await this.resolveActor(tenant, activity.from?.aadObjectId);

    if ("reason" in actor) {
      await say({ text: actor.reason });

      return { kind: "refused", reason: actor.reason };
    }

    return teamsTurn(
      this.deps,
      { ...actor, tenant, conversation: to.conversationId, say },
      activity,
    );
  }

  private async resolveActor(tenant: string, aad?: string) {
    const orgId = await this.deps.directory.orgOfTenant(tenant);

    if (!orgId) {
      return {
        reason: "This Microsoft Teams tenant isn't connected to a Kado org.",
      };
    }

    if (!aad) {
      return unlinked;
    }

    const login = await this.deps.directory.loginOf(tenant, aad);

    if (!login) {
      return unlinked;
    }

    const scope = await this.deps.orgs.resolve(orgId);

    if (!(await isMember(this.deps, scope, login))) {
      return { reason: `${login} isn't a member of ${scope.name}.` };
    }

    return { scope, login, aad };
  }
}
