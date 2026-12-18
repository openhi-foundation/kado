import { defineProduct, type Connector, type Control } from "@kado/product";
import type { RoleDefinition } from "@kado/protocol";

// A product's own pieces, written against @kado/product's public surface only.

export const designer: RoleDefinition = {
  name: "designer",
  displayName: "Designer",
  description: "Designs screens and writes the front-end for them",
  size: "medium",
  agents: ["claude"],
  needs: [],
  machine: true,
  instructions: "You are the Designer. Keep to the design system.",
  source: "product",
};

export const noDeletes: Control = {
  name: "no-deletes",
  description: "Agents may not run rm",
  check: (action) =>
    action.kind === "command" && /^\s*rm\b/.test(action.subject)
      ? { verdict: "deny", reason: "deleting is not allowed" }
      : { verdict: "allow" },
};

export const tracker: Connector = {
  name: "tracker",
  tools: [
    { name: "search", description: "Find issues", access: "read" },
    { name: "create", description: "Open an issue", access: "write" },
  ],
  secrets: ["TRACKER_KEY"],
  egress: ["tracker.example.com"],
};

export const fixtureProduct = defineProduct({
  name: "fixture",
  roles: [designer],
  controls: [noDeletes],
  connectors: [tracker],
});
