import type { ConnectionProvider } from "@kado/protocol";
import type { Tool } from "./assistant/assistant";

/**
 * A connector: everything Kado knows about one outside system in one place,
 * so a system is added (or a first-party one cordoned off) without
 * touching the router, the prompt or the worker. Every part is optional; a
 * connector has what it uses.
 */

/** How events from the system come in: webhooks, polling or a chat socket. */
export interface ConnectorIngress {
  readonly kind: "webhook" | "poll" | "socket";
  /** The events it turns into work, such as "issue_comment". */
  readonly events: ReadonlyArray<string>;
}

/** A link a connector puts on a card (issue or PR) for people to follow. */
export interface CardLink {
  readonly label: string;
  readonly url: string;
}

/** What the system shows on a card, found in the card's own text. */
export interface ConnectorCardSurface {
  links(cardText: string): ReadonlyArray<CardLink>;
}

/** Where the connector's secrets are kept, and who holds them. */
export interface ConnectorSecrets {
  /** The Connection provider whose secret this is. */
  readonly provider: ConnectionProvider;
  /** Always the coordinator: a worker container is never handed these. */
  readonly holder: "coordinator";
}

export interface Connector<Deps = never> {
  readonly id: string;
  readonly ingress?: ConnectorIngress;
  readonly cardSurface?: ConnectorCardSurface;
  /** The tools the assistant gets, made from what the installation has. */
  readonly tools?: (deps: Deps) => ReadonlyArray<Tool>;
  readonly secrets?: ConnectorSecrets;
  /** Hosts its calls reach, which the coordinator makes (never a run). */
  readonly egress?: ReadonlyArray<string>;
}
