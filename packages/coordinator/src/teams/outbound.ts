import { describeHits, scanOutbound } from "@kado/protocol";
import { vetServiceUrl } from "./activity";
import type {
  TeamsConversationRef,
  TeamsMessage,
  TeamsTransport,
} from "./activity";

/** Raised when the outbound scan stopped a message; names the rules, never the value. */
export class TeamsBlocked extends Error {
  public constructor(public readonly reason: string) {
    super(reason);
  }
}

const textsOf = (value: unknown): Array<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(textsOf)
      : value && typeof value === "object"
        ? Object.values(value).flatMap(textsOf)
        : [];

/**
 * Everything Kado says in Teams goes through here: the text and every string
 * in a card are scanned for secrets and decoys first (the same scan as Slack
 * and GitHub), and a hit sends nothing but a notice of what was held.
 */
export class TeamsOutbound {
  public constructor(
    private readonly transport: TeamsTransport,
    private readonly secrets: () => ReadonlyArray<string> = () => [],
    /** The run's planted decoys, as `McpConnectors` takes them. */
    private readonly decoys: () => ReadonlyArray<string> = () => [],
  ) {}

  public async send(to: TeamsConversationRef, message: TeamsMessage) {
    if (to.serviceUrl) await vetServiceUrl(to.serviceUrl);
    const hits = scanOutbound(
      [message.text, ...textsOf(message.card)].join("\n"),
      { where: "prose", secrets: this.secrets(), decoys: this.decoys() },
    );
    if (hits.length) {
      const reason = `it contains ${describeHits(hits)}`;
      await this.transport.send(to, {
        text: `Kado held a message before sending it: ${reason}. Nothing was posted.`,
      });
      throw new TeamsBlocked(reason);
    }
    await this.transport.send(to, message);
  }
}
