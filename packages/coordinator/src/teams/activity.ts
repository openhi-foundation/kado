import { vetMcpUrl, type HostLookup } from "../mcp-connector";

/**
 * The part of a Bot Framework activity the Teams connector reads. Teams
 * sends a message when someone writes, and an `invoke`-free message with a
 * `value` when someone presses an Action.Submit button on a card.
 */
export interface TeamsActivity {
  readonly type: "message" | "conversationUpdate" | (string & {});
  readonly id?: string;
  /** Where replies go: the Bot Framework connector host the activity came from. */
  readonly serviceUrl?: string;
  readonly text?: string;
  readonly from?: {
    readonly id?: string;
    /** The person's Entra ID object id: the identity Kado maps, never the display name. */
    readonly aadObjectId?: string;
    readonly name?: string;
  };
  readonly conversation?: {
    readonly id: string;
    readonly conversationType?: "personal" | "channel" | "groupChat";
    readonly tenantId?: string;
  };
  readonly channelData?: {
    readonly tenant?: { readonly id?: string };
  };
  /** What a card button submitted. */
  readonly value?: unknown;
}

/** Where a message goes back to: the conversation it came from. */
export interface TeamsConversationRef {
  readonly tenantId: string;
  readonly conversationId: string;
  /** The activity's `serviceUrl`; vetted before anything is sent to it. */
  readonly serviceUrl?: string;
  /** The activity being answered, so a reply threads under it. */
  readonly replyToId?: string;
}

/** Hosts Teams' Bot Framework connector answers from (public cloud and sovereign ones). */
const SERVICE_HOSTS =
  /(^|\.)(smba\.trafficmanager\.net|botframework\.(com|us|cn)|teams\.microsoft\.(com|us))$/i;

/**
 * Whether Kado may post to this `serviceUrl`: https with no credentials, on
 * a Microsoft Bot Framework or Teams host, and resolving to no private,
 * loopback, link-local or metadata address (the check `vetMcpUrl` makes for
 * MCP connectors), and returns the addresses it vetted. A forged activity can't aim Kado's bot token elsewhere.
 */
export const vetServiceUrl = async (
  value: string,
  lookup?: HostLookup,
): Promise<{ url: URL; addresses: ReadonlyArray<string> }> => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("the serviceUrl isn't a URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !SERVICE_HOSTS.test(url.hostname.replace(/\.$/, ""))
  ) {
    throw new Error("the serviceUrl isn't a Microsoft Bot Framework host");
  }
  try {
    // The addresses vetted here are the only ones a send may connect to.
    const vetted = await vetMcpUrl(value, lookup, true);
    return { url, addresses: vetted.addresses };
  } catch {
    throw new Error("the serviceUrl resolves to a private or internal address");
  }
};

/** What Kado posts: text, and an Adaptive Card when there are buttons. */
export interface TeamsMessage {
  readonly text: string;
  readonly card?: Record<string, unknown>;
}

/** Sends to Teams (the Bot Framework connector). The host holds its credentials. */
export interface TeamsTransport {
  send(to: TeamsConversationRef, message: TeamsMessage): Promise<void>;
}

/**
 * The tenant an activity came from. Both places Teams states it must agree:
 * when they differ, or neither is present, there is no tenant to trust.
 * (The host must also have validated the Bot Framework JWT before this.)
 */
export const tenantOf = (activity: TeamsActivity): string | undefined => {
  const a = activity.channelData?.tenant?.id?.toLowerCase();
  const b = activity.conversation?.tenantId?.toLowerCase();
  if (a && b && a !== b) return undefined;
  return a ?? b;
};
