import { pinnedFetch, type HostLookup } from "../mcp-connector";
import {
  vetServiceUrl,
  type TeamsConversationRef,
  type TeamsMessage,
  type TeamsTransport,
} from "./activity";

export interface BotFrameworkTransportOptions {
  /** The bot's access token for the Bot Framework connector. */
  readonly token: () => Promise<string>;
  readonly lookup?: HostLookup;
  /** A fetch that connects only to the addresses; `pinnedFetch` unless a spec stands in. */
  readonly pin?: (addresses: ReadonlyArray<string>) => typeof fetch;
}

/**
 * Posts to the activity's `serviceUrl`. The URL is vetted once and the
 * connection is pinned to the addresses that vetting took, so a name that
 * re-resolves to a private address afterwards is never connected to.
 */
export class BotFrameworkTransport implements TeamsTransport {
  public constructor(private readonly options: BotFrameworkTransportOptions) {}

  public async send(
    to: TeamsConversationRef,
    message: TeamsMessage,
  ): Promise<void> {
    if (!to.serviceUrl) throw new Error("no serviceUrl to post to");
    const { url, addresses } = await vetServiceUrl(
      to.serviceUrl,
      this.options.lookup,
    );
    const base = url.href.replace(/\/+$/, "");
    const path = `/v3/conversations/${encodeURIComponent(to.conversationId)}/activities${
      to.replyToId ? `/${encodeURIComponent(to.replyToId)}` : ""
    }`;
    const body = {
      type: "message",
      text: message.text,
      ...(message.card
        ? {
            attachments: [
              {
                contentType: "application/vnd.microsoft.card.adaptive",
                content: message.card,
              },
            ],
          }
        : {}),
      ...(to.replyToId ? { replyToId: to.replyToId } : {}),
    };
    const send = (this.options.pin ?? pinnedFetch)(addresses);
    const response = await send(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await this.options.token()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      // A redirect would carry the bearer token to an address nobody vetted.
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Teams answered ${response.status}`);
    }
  }
}

/** The bot's token from Entra ID (client credentials), cached until near expiry. */
export const botFrameworkToken = (
  appId: string,
  secret: () => Promise<string>,
  tenant = "botframework.com",
  get: typeof fetch = fetch,
  now: () => number = Date.now,
): (() => Promise<string>) => {
  let cached: { value: string; until: number } | undefined;
  let inflight: Promise<string> | undefined;
  const fetchToken = async () => {
    const res = await get(
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: appId,
          client_secret: await secret(),
          scope: "https://api.botframework.com/.default",
        }).toString(),
      },
    );
    if (!res.ok) throw new Error(`token request answered ${res.status}`);
    const json = (await res.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    const expiresIn = Number(json.expires_in);
    if (
      typeof json.access_token !== "string" ||
      !json.access_token ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0
    ) {
      throw new Error("token response has no access_token or expires_in");
    }
    cached = {
      value: json.access_token,
      until: now() + Math.max(expiresIn - 60, 0) * 1000,
    };
    return cached.value;
  };
  return async () => {
    if (cached && cached.until > now()) return cached.value;
    inflight ??= fetchToken().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
};
