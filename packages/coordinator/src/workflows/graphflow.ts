import { createHash } from "node:crypto";
import {
  containsDecoy,
  describeHits,
  scanOutbound,
  WorkflowInputs as WorkflowInputsSchema,
  gflName,
  hasDecision,
  ENGINE_VARIABLES,
  resolveVersion,
  type OrgWorkflows,
  type ResolvedWorkflow,
  type RunStatus,
  type WorkflowDefinition,
  type WorkflowInputs,
} from "@kado/protocol";

/**
 * GraphFlow invocation: matching a request to an approved diagram in an
 * organization's registry, binding its inputs, and launching or scheduling it
 * through the GraphFlow runtime connector. Nothing here reads GFL text, so it
 * belongs to every build; only the hosted build loads the GFL package.
 */

/** What the runtime says about a diagram version before anything starts. */
export interface DiagramStatus {
  /** A person approved this version for use. */
  readonly approved: boolean;
  /** Its contracts compiled and verified. */
  readonly verified: boolean;
  /** It reaches outside the organization (sends, publishes, calls out). */
  readonly external: boolean;
}

/** A step waiting on a person, as the runtime reports it. */
export interface ApprovalPrompt {
  readonly step: string;
  readonly prompt: string;
  readonly outcomes: ReadonlyArray<string>;
}

export interface GraphflowRun {
  /** The runtime's durable run id. */
  readonly runId: string;
  readonly status: RunStatus;
  readonly approvals: ReadonlyArray<ApprovalPrompt>;
}

export interface GraphflowTrigger {
  readonly triggerId: string;
  readonly active: boolean;
}

export interface GraphflowOrigin {
  readonly org: string;
  /** The conversation the request came from. */
  readonly thread: string;
  readonly requestedBy: string;
}

/** The GraphFlow runtime connector. */
export interface GraphflowRuntime {
  status(ref: {
    org: string;
    workflow: string;
    version: string;
  }): Promise<DiagramStatus>;
  /** A one-off run. The same key returns the same run. */
  launch(request: {
    idempotencyKey: string;
    org: string;
    workflow: string;
    version: string;
    inputs: WorkflowInputs;
    origin: GraphflowOrigin;
  }): Promise<GraphflowRun>;
  /** A scheduled trigger that starts the diagram. The same key returns the same trigger. */
  schedule(request: {
    idempotencyKey: string;
    org: string;
    workflow: string;
    version: string;
    inputs: WorkflowInputs;
    interval: string;
    timezone?: string;
    origin: GraphflowOrigin;
  }): Promise<GraphflowTrigger>;
}

/** A workflow input: `.name: :type`, required unless the diagram gives it a default. */
export interface InputSpec {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly default?: string | number | boolean;
}

export interface Picked {
  readonly resolved: ResolvedWorkflow;
  readonly def: WorkflowDefinition;
  readonly title: string;
  readonly description?: string;
  readonly inputs: ReadonlyArray<InputSpec>;
}

const plain = (v: unknown): string | number | boolean | undefined =>
  typeof v === "string"
    ? gflName(v)
    : typeof v === "number" || typeof v === "boolean"
      ? v
      : undefined;

type Plain = string | number | boolean;

/** A value read as the given input type, or undefined when it doesn't fit. */
const coerce = (type: string, v: unknown): Plain | undefined => {
  switch (type) {
    case "number": {
      if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
      if (typeof v !== "string" || v.trim() === "") return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    }
    case "boolean":
      if (typeof v === "boolean") return v;
      return v === "true" ? true : v === "false" ? false : undefined;
    default:
      return typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
        ? String(v)
        : undefined;
  }
};

/** The inputs a diagram declares, with the defaults its variables carry. */
export const inputSpecs = (
  declared: Readonly<Record<string, string>> | undefined,
  variables: Readonly<Record<string, unknown>> | undefined,
): InputSpec[] => {
  const defaults = new Map<string, string | number | boolean>();
  for (const [k, v] of Object.entries(variables ?? {})) {
    const name = gflName(k);
    const given = plain(v);
    if (
      name.startsWith(gflName(ENGINE_VARIABLES.inputPrefix)) &&
      given !== undefined
    ) {
      defaults.set(
        name.slice(gflName(ENGINE_VARIABLES.inputPrefix).length),
        given,
      );
    }
  }
  return Object.entries(declared ?? {}).map(([k, type]) => {
    const name = gflName(k);
    const kind = gflName(type);
    // A default that doesn't fit its type is no default: ask instead.
    const fallback = coerce(kind, defaults.get(name));
    return {
      name,
      type: kind,
      required: fallback === undefined,
      ...(fallback !== undefined ? { default: fallback } : {}),
    };
  });
};

/** A workflow of the registry at a version (its current one by default). */
export const pickWorkflow = (
  registry: OrgWorkflows | undefined,
  name: string,
  version?: string,
): Picked | undefined => {
  const def = registry?.workflows.find(
    (w) => w.name.toLowerCase() === name.toLowerCase(),
  );
  if (!def) return undefined;
  const resolved = resolveVersion(def, version);
  if (!resolved) return undefined;
  const raw = def.versions.find(
    (v) => v.version === resolved.version,
  )?.workflow;
  return {
    resolved,
    def,
    title: def.title ?? raw?.title ?? def.name,
    ...(raw?.description ? { description: raw.description } : {}),
    inputs: inputSpecs(raw?.inputs, raw?.variables),
  };
};

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2);

/** The registry's workflows that fit a request, best first. */
export const matchWorkflows = (
  registry: OrgWorkflows | undefined,
  query: string,
): Array<{
  name: string;
  title: string;
  description?: string;
  score: number;
}> => {
  const wanted = new Set(words(query));
  const out: Array<{
    name: string;
    title: string;
    description?: string;
    score: number;
  }> = [];
  for (const def of registry?.workflows ?? []) {
    const p = pickWorkflow(registry, def.name);
    if (!p) continue;
    const have = new Set(
      words([def.name, p.title, p.description ?? ""].join(" ")),
    );
    let score = 0;
    for (const w of wanted) if (have.has(w)) score += 1;
    if (score > 0 || wanted.size === 0) {
      out.push({
        name: def.name,
        title: p.title,
        ...(p.description ? { description: p.description } : {}),
        score,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
};

/** The most inputs one launch carries. */
export const MAX_INPUTS = 50;

export interface Binding {
  readonly inputs: WorkflowInputs;
  /** Required inputs nobody gave: ask, never guess. */
  readonly missing: ReadonlyArray<InputSpec>;
  /** Given values that don't fit, or that the diagram doesn't take. */
  readonly invalid: ReadonlyArray<string>;
}

/** Bind given values to a diagram's inputs; defaults fill only what the diagram defaults. */
export const bindInputs = (
  specs: ReadonlyArray<InputSpec>,
  given: Readonly<Record<string, unknown>>,
): Binding => {
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    return {
      inputs: {},
      missing: [],
      invalid: ["inputs should be an object of input name to value"],
    };
  }
  const byName = new Map(specs.map((s) => [s.name, s]));
  const inputs: Record<string, string | number | boolean> = {};
  const invalid: string[] = [];
  for (const [k, v] of Object.entries(given)) {
    const name = gflName(k);
    const spec = byName.get(name);
    if (!spec) {
      invalid.push(`"${name}" isn't an input of this workflow`);
      continue;
    }
    if (v === undefined || v === null || v === "") continue;
    const bad = () =>
      invalid.push(
        `"${name}" should be ${spec.type}, not ${JSON.stringify(v)}`,
      );
    const value = coerce(spec.type, v);
    if (value === undefined) bad();
    else inputs[name] = value;
  }
  const missing = specs.filter(
    (s) => s.required && inputs[s.name] === undefined,
  );
  for (const s of specs) {
    if (
      !s.required &&
      inputs[s.name] === undefined &&
      s.default !== undefined
    ) {
      inputs[s.name] = s.default;
    }
  }
  return { inputs, missing, invalid };
};

/** What needs a person's yes before this starts: crossing approval or external boundaries. */
export const boundaries = (
  workflow: ResolvedWorkflow,
  status: DiagramStatus,
): Array<"external" | "approval"> => [
  ...(status.external ? (["external"] as const) : []),
  ...(hasDecision(workflow) ? (["approval"] as const) : []),
];

/** Why a diagram can't be run, or undefined when it is approved and verified. */
export const unapprovedReason = (
  name: string,
  version: string,
  status: DiagramStatus,
): string | undefined => {
  if (!status.approved) return `${name}@${version} isn't approved for use`;
  if (!status.verified) return `${name}@${version} hasn't been verified`;
  return undefined;
};

/** Slack's mrkdwn control characters, so nothing echoed pings or links. */
export const slackSafe = (v: unknown): string =>
  String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** How often a schedule runs: hourly, daily, weekly, or every N minutes, hours or days. */
export const SCHEDULE_INTERVAL = /^(hourly|daily|weekly|\d{1,3}[mhd])$/i;

/** Why a schedule's interval or time zone won't do, or undefined. */
export const scheduleProblem = (
  interval: string | undefined,
  timezone: string | undefined,
): string | undefined => {
  if (!interval) {
    return "a scheduled deploy needs an interval, such as daily or 4h";
  }
  if (!SCHEDULE_INTERVAL.test(interval)) {
    return `"${slackSafe(interval)}" isn't an interval; use hourly, daily, weekly, or a number with m, h or d, such as 4h`;
  }
  if (timezone !== undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch {
      return `"${slackSafe(timezone)}" isn't an IANA time zone, such as Europe/London`;
    }
  }
  return undefined;
};

/** The thread's report of a run: its durable id, status and what waits on a person. */
export const runReport = (
  name: string,
  version: string,
  run: GraphflowRun,
): string =>
  [
    `*${slackSafe(name)}@${slackSafe(version)}* started: run \`${slackSafe(run.runId)}\`, ${slackSafe(run.status.replace(/_/g, " "))}.`,
    ...run.approvals.map(
      (a) =>
        `• Waiting on a person at "${slackSafe(a.step)}": ${slackSafe(a.prompt)} (${a.outcomes.map(slackSafe).join(" / ")})`,
    ),
  ].join("\n");

export const triggerReport = (
  name: string,
  version: string,
  interval: string,
  t: GraphflowTrigger,
): string =>
  `*${slackSafe(name)}@${slackSafe(version)}* is deployed on a schedule (${slackSafe(interval)}): trigger \`${slackSafe(t.triggerId)}\`, ${t.active ? "active" : "inactive"}.`;

/** What a confirmed (or unconfirmed) launch is made of. */
export interface LaunchRequest {
  readonly org: string;
  readonly workflow: string;
  readonly version?: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly mode: "run" | "schedule";
  readonly interval?: string;
  readonly timezone?: string;
}

export type LaunchPlan =
  | {
      readonly ready: true;
      readonly picked: Picked;
      readonly inputs: WorkflowInputs;
      readonly status: DiagramStatus;
      readonly boundaries: Array<"external" | "approval">;
    }
  | {
      readonly ready: false;
      readonly problem: string;
      readonly missing?: ReadonlyArray<InputSpec>;
    };

/** Check a request end to end without starting anything. */
export const planLaunch = async (
  registry: OrgWorkflows | undefined,
  runtime: GraphflowRuntime,
  req: LaunchRequest,
): Promise<LaunchPlan> => {
  const picked = pickWorkflow(registry, req.workflow, req.version);
  if (!picked) {
    return {
      ready: false,
      problem: `${req.org} has no workflow "${req.workflow}"${req.version ? ` at ${req.version}` : ""}`,
    };
  }
  const { name, version } = picked.resolved;
  const status = await runtime.status({
    org: req.org,
    workflow: name,
    version,
  });
  const refused = unapprovedReason(name, version, status);
  if (refused) return { ready: false, problem: refused };
  if (req.mode === "schedule") {
    const problem = scheduleProblem(req.interval, req.timezone);
    if (problem) return { ready: false, problem };
  }
  const bound = bindInputs(picked.inputs, req.inputs);
  if (bound.invalid.length) {
    return { ready: false, problem: bound.invalid.join("; ") };
  }
  if (bound.missing.length) {
    return {
      ready: false,
      problem: `missing required input(s): ${bound.missing.map((m) => m.name).join(", ")}. Ask the person for them`,
      missing: bound.missing,
    };
  }
  const shaped = WorkflowInputsSchema.safeParse(bound.inputs);
  if (!shaped.success || Object.keys(bound.inputs).length > MAX_INPUTS) {
    return { ready: false, problem: "the inputs are too many or too large" };
  }
  const text = Object.entries(bound.inputs)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join("\n");
  const hits = scanOutbound(text, { where: "prose" });
  if (containsDecoy(text)) {
    return {
      ready: false,
      problem: "the inputs hold a planted decoy credential",
    };
  }
  if (hits.length) {
    return {
      ready: false,
      problem: `the inputs ${describeHits(hits)}; secrets don't go into a workflow run`,
    };
  }
  return {
    ready: true,
    picked,
    inputs: bound.inputs,
    status,
    boundaries: boundaries(picked.resolved, status),
  };
};

/** Start it. The key is derived from the request, so a repeat is the same run. */
export const carryOutLaunch = async (
  plan: Extract<LaunchPlan, { ready: true }>,
  runtime: GraphflowRuntime,
  req: LaunchRequest,
  origin: GraphflowOrigin,
  /**
   * What makes this request its own: the confirmed proposal's id, or when
   * the person asked. A retry of the same one is the same run; the same
   * request made again later is not.
   */
  requestId: string,
): Promise<string> => {
  const { name, version } = plan.picked.resolved;
  const idempotencyKey = `gf_${createHash("sha256")
    .update(
      JSON.stringify({
        org: req.org,
        name,
        version,
        mode: req.mode,
        interval: req.interval ?? null,
        timezone: req.timezone ?? null,
        thread: origin.thread,
        request: requestId,
        inputs: Object.entries(plan.inputs).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      }),
    )
    .digest("hex")}`;
  const base = {
    idempotencyKey,
    org: req.org,
    workflow: name,
    version,
    inputs: plan.inputs,
    origin,
  };
  if (req.mode === "schedule") {
    const trigger = await runtime.schedule({
      ...base,
      interval: req.interval!,
      ...(req.timezone ? { timezone: req.timezone } : {}),
    });
    return triggerReport(name, version, req.interval!, trigger);
  }
  return runReport(name, version, await runtime.launch(base));
};
