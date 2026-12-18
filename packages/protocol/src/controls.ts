// What a worker needs from a product: controls, connectors and egress rules.
// Pure types and checks, so the worker does not depend on @kado/product.
/** What a control is asked about: one thing an agent is about to do. */
export interface ControlAction {
  /** The kind of thing: "tool", "command", "network", or a name the product defines. */
  readonly kind: string;
  /** What it is: a tool name, a command line, a host. */
  readonly subject: string;
  readonly organization?: string;
  readonly role?: string;
}

/**
 * A control's answer, in the guard's own words: `allow` lets the action
 * go, `deny` stops the run, `hold` sends it to Kado's reviewer.
 */
export type ControlVerdict =
  | { readonly verdict: "allow" }
  | { readonly verdict: "deny"; readonly reason: string }
  | { readonly verdict: "hold"; readonly reason: string };

/** A product's own rule about what agents may do, run by `runControls`, which Kado's guard and model proxy call. */
export interface Control {
  readonly name: string;
  readonly description?: string;
  check(action: ControlAction): ControlVerdict | Promise<ControlVerdict>;
}

/**
 * A tool a connector offers. The guard holds a `write` tool's call for
 * review, as `writeToolsOf` names it (`mcp__<connector>__<tool>`).
 */
export interface ConnectorTool {
  readonly name: string;
  readonly description: string;
  readonly access: "read" | "write";
}

/** A connection to something outside Kado that a product adds. */
export interface Connector {
  readonly name: string;
  readonly description?: string;
  readonly tools?: ReadonlyArray<ConnectorTool>;
  /** Names of the secrets it needs; the coordinator holds them. */
  readonly secrets?: ReadonlyArray<string>;
  /** Hosts it talks to. `egressHostsOf` lists them; the guard allows them for the run. */
  readonly egress?: ReadonlyArray<string>;
}

/**
 * Every product control, in order. The first `deny` stops the action; with
 * none, the first `hold` holds it; otherwise it's allowed.
 */
export const runControls = async (
  product: { readonly controls: ReadonlyArray<Control> },
  action: ControlAction,
): Promise<ControlVerdict> => {
  let held: ControlVerdict | undefined;
  for (const control of product.controls) {
    const answer: unknown = await control.check(action);
    const kind =
      typeof answer === "object" && answer !== null && "verdict" in answer
        ? (answer as { readonly verdict?: unknown }).verdict
        : undefined;
    if (kind === "allow") continue;
    if (kind === "deny" || kind === "hold") {
      const reason = (answer as { readonly reason?: unknown }).reason;
      const named: ControlVerdict = {
        verdict: kind,
        reason: `${control.name}: ${
          typeof reason === "string" ? reason : "no reason given"
        }`,
      };
      if (kind === "deny") return named;
      held ??= named;
      continue;
    }
    return {
      verdict: "deny",
      reason: `${control.name}: returned an unexpected verdict`,
    };
  }
  return held ?? { verdict: "allow" };
};

/** Something about to leave Kado for a host. */
export interface EgressRequest {
  readonly owner: string;
  readonly host: string;
  /** What for, such as `model` or a connector's name. */
  readonly purpose: string;
  /** The payload may carry protected data. */
  readonly protectedData: boolean;
}

export type EgressVerdict =
  { readonly allow: true } | { readonly allow: false; readonly reason: string };

/** A product's rule for what may leave. Every rule must allow. */
export interface EgressControl {
  readonly name: string;
  check(request: EgressRequest): EgressVerdict | Promise<EgressVerdict>;
}

const readOwnProperty = (target: object, key: string): unknown =>
  Object.getOwnPropertyDescriptor(target, key)?.value;

const denialReason = (controlName: string, answer: object): string => {
  const reason = readOwnProperty(answer, "reason");

  return `${controlName}: ${
    typeof reason === "string" ? reason : "no reason given"
  }`;
};

const checkEgressVerdict = (
  controlName: string,
  answer: unknown,
): EgressVerdict => {
  if (typeof answer !== "object" || answer === null) {
    return {
      allow: false,
      reason: `${controlName}: returned an unexpected verdict`,
    };
  }

  const allow = readOwnProperty(answer, "allow");

  if (allow === true) {
    return { allow: true };
  }

  if (allow === false) {
    return { allow: false, reason: denialReason(controlName, answer) };
  }

  return {
    allow: false,
    reason: `${controlName}: returned an unexpected verdict`,
  };
};

const runOneEgressControl = async (
  control: EgressControl,
  request: EgressRequest,
): Promise<EgressVerdict> =>
  checkEgressVerdict(control.name, await control.check(request));

/**
 * Every egress control, in order. The first refusal wins and is named for
 * the control that gave it; malformed verdicts fail closed, and throwing
 * controls propagate fail-closed.
 */
export const checkEgress = async (
  controls: ReadonlyArray<EgressControl>,
  request: EgressRequest,
): Promise<EgressVerdict> => {
  for (const control of controls) {
    const verdict = await runOneEgressControl(control, request);

    if (!verdict.allow) {
      return verdict;
    }
  }

  return { allow: true };
};

/**
 * Default software-engineering verification command patterns allowed in
 * `verify-only` phases when a product or phase does not override them.
 */
export const SWE_VERIFY_COMMAND_PATTERNS: ReadonlyArray<string> = [
  "^bun\\s+(?:test|lint|fmt\\s+--check|x\\s+tsc)(?:\\s|$)",
  "^bun\\s+run\\s+(?:test|lint|fmt:check|check|build|build:all|compile|typecheck)(?:\\s|$)",
  "^(?:npm|pnpm)\\s+(?:test|run\\s+(?:test|lint|check|build|typecheck))(?:\\s|$)",
  "^yarn\\s+(?:test|lint|check|build)(?:\\s|$)",
  "^(?:tsc|pytest)(?:\\s|$)",
  "^cargo\\s+(?:test|check|clippy)(?:\\s|$)",
  "^go\\s+(?:test|vet|build)(?:\\s|$)",
];

/** Default directory names skipped anywhere during SWE workspace tree hashing. */
export const SWE_TREE_SKIP_DIRS = [".git", "node_modules"] as const;

/** Default root-level output directory names skipped during SWE workspace tree hashing. */
export const SWE_TREE_ROOT_SKIP_DIRS = ["dist", "lib"] as const;

/** The tool name an agent sees for a connector's tool, through MCP. */
export const connectorToolName = (connector: string, tool: string): string =>
  `mcp__${connector}__${tool}`;

const connectorToolsByAccess = (
  product: { readonly connectors: ReadonlyArray<Connector> },
  access: ConnectorTool["access"],
): Array<string> =>
  product.connectors.flatMap((c) =>
    (c.tools ?? [])
      .filter((t) => t.access === access)
      .map((t) => connectorToolName(c.name, t.name)),
  );

/** The agent-facing names of the connectors' read tools, which stay allowed. */
export const readToolsOf = (product: {
  readonly connectors: ReadonlyArray<Connector>;
}): Array<string> => connectorToolsByAccess(product, "read");

/** The agent-facing names of the connectors' write tools, which need review. */
export const writeToolsOf = (product: {
  readonly connectors: ReadonlyArray<Connector>;
}): Array<string> => connectorToolsByAccess(product, "write");

/** The hosts the product's connectors talk to, for an org's egress allowlist. */
export const egressHostsOf = (product: {
  readonly connectors: ReadonlyArray<Connector>;
}): Array<string> => [
  ...new Set(
    product.connectors.flatMap((c) =>
      (c.egress ?? []).map((h) => h.trim().toLowerCase()),
    ),
  ),
];

/** The engines Kado ships; a product's engines can't take these ids. */
export const BUILT_IN_ENGINES = ["claude", "codex", "opencode"] as const;
