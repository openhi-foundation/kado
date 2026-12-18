import type { Connector } from "../connector";

/**
 * Microsoft Teams as a connector: events come in as Bot Framework
 * activities on a webhook, and nothing else in the coordinator names it.
 * Leave it out and Kado builds and runs as before. The bot's credentials
 * stay with the host that builds the transport, never a worker.
 */
export const teamsConnector: Connector = {
  id: "teams",
  ingress: { kind: "webhook", events: ["message"] },
  egress: [
    "smba.trafficmanager.net",
    "login.microsoftonline.com",
    "login.botframework.com",
    "token.botframework.com",
  ],
};
