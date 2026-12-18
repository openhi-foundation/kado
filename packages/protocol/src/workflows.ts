import { z } from "zod";
import { Artifact } from "./artifacts";
import {
  GflBoolean,
  gflKeyword,
  normalizeGflVars,
  unquoteGflLiteral,
} from "./gfl-values";
import { JsonValue } from "./json";

/**
 * Bring-your-own workflows. An organization registers named, versioned
 * workflows, each version a GFL workflow object: a diagram of steps in
 * swimlanes (roles), joined by edges that may carry a label such as `yes` or
 * `no`, and the result it returns (a code change, or an artifact such as a
 * design brief). A board names the workflow
 * it uses and maps its columns to steps; a card can pick its own. An engine
 * outside Kado (a provider) can run the diagram. Cards on boards that name
 * nothing run the built-in software delivery workflow. The provider contract
 * is documented in docs/workflows.md.
 */

/** The version of the provider contract a provider and Kado speak. */
export const WORKFLOW_CONTRACT_VERSION = 1;

/** What a bound workflow returns. */
export const WORKFLOW_RESULTS = ["code", "artifact"] as const;
export const WorkflowResult = z.enum(WORKFLOW_RESULTS);
export type WorkflowResult = z.infer<typeof WorkflowResult>;

export const Slug = z
  .string()
  .regex(/^[a-z][a-z0-9._-]{0,63}$/i, "a short name");

const GflScalarValue = z.union([z.string(), z.number(), z.boolean()]);

/** The inputs a workflow is started with; plain values only. */
export const WorkflowInputs = z
  .record(
    z.string().min(1).max(100),
    z.union([z.string().max(10_000), z.number(), z.boolean()]),
  )
  .default({});
export type WorkflowInputs = z.infer<typeof WorkflowInputs>;

/**
 * The expected result of a binding. An artifact result names what kind of
 * artifact comes back ("design-brief", "operations-checklist", or your own),
 * and never leads to a branch or a pull request.
 */
export const ExpectedResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("code") }),
  z.strictObject({
    kind: z.literal("artifact"),
    artifact: Slug,
    format: z.enum(["markdown", "text", "json"]).default("markdown"),
  }),
]);
export type ExpectedResult = z.infer<typeof ExpectedResult>;

// Registry ---------------------------------------------------------------

/**
 * The registry stores each workflow version as a GFL workflow object
 * (RFC 048): swimlanes are the roles, `model` holds the steps and their
 * labelled edges, `outputs` is the expected result. These types are the
 * object's shape as Kado reads it; nothing here depends on the GFL package.
 * Fields Kado doesn't read are kept as they are.
 */

/** What a step is in a workflow diagram. */
export const STEP_KINDS = ["task", "decision", "wait", "milestone"] as const;
export const StepKind = z.enum(STEP_KINDS);
export type StepKind = z.infer<typeof StepKind>;

/** A step's id in the diagram: GFL's outline id, such as `1` or `2.1`. */
export const StepId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/i, "a step id");

/** The outcome a GFL edge out of a decision carries. */
export const GFL_PORTS = ["yes", "no", "maybe"] as const;
export type GflPort = (typeof GFL_PORTS)[number];

/** An edge of a GFL node: its target and, out of a decision, its port. */
export const GflEdge = z.looseObject({
  target: StepId,
  label: z.enum(GFL_PORTS).optional(),
});
export type GflEdge = z.infer<typeof GflEdge>;

/**
 * A GFL swimlane: a role, by name. Who holds it is Kado's own config beside
 * the stored workflow (`WorkflowDefinition.holders`), never in the object.
 */
export const GflSwimlane = z.looseObject({
  name: z.string().min(1).max(100),
});
export type GflSwimlane = z.infer<typeof GflSwimlane>;

/** A bounded list of GFL contract expressions (`requires`, `ensures`, `properties`). */
export const ContractList = z.array(z.string().max(1000)).max(20);

/** A GFL node action: what runs when a step executes, with optional contracts. */
export const GflNodeAction = z.looseObject({
  title: z.string().max(200).optional(),
  on: z.string().max(40).optional(),
  status: z.string().max(40).optional(),
  calls: z.string().max(2000).optional(),
  assigns: z.string().max(200).optional(),
  requires: ContractList.optional(),
  ensures: ContractList.optional(),
});
export type GflNodeAction = z.infer<typeof GflNodeAction>;

/** A GFL model node: a step. Decision ports may be renamed with `<port>-label`. */
export const GflNode = z.looseObject({
  id: StepId,
  type: z.string().min(1).max(40),
  title: z.string().min(1).max(200),
  description: z.string().max(4000).optional(),
  swimlane: z.string().min(1).max(100).optional(),
  edges: z.array(GflEdge).max(10).optional(),
  variables: z.record(z.string(), JsonValue).optional(),
  action: GflNodeAction.optional(),
  actions: z.array(GflNodeAction).max(16).optional(),
  requires: ContractList.optional(),
  ensures: ContractList.optional(),
  properties: ContractList.optional(),
  diagram: z.string().min(1).max(100).optional(),
  "yes-label": z.string().min(1).max(40).optional(),
  "no-label": z.string().min(1).max(40).optional(),
  "maybe-label": z.string().min(1).max(40).optional(),
});
export type GflNode = z.infer<typeof GflNode>;

/** A GFL workflow object (`DiagramDef`), trimmed to what a workflow needs. */
export const GflWorkflow = z.looseObject({
  type: z.enum(["blueprint", "instance"]).default("blueprint"),
  key: z.string().min(1).max(100),
  title: z.string().max(200).optional(),
  description: z.string().max(10_000).optional(),
  swimlanes: z.array(GflSwimlane).max(30).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  outputs: z.record(z.string(), z.string()).optional(),
  variables: z.record(z.string(), JsonValue).optional(),
  requires: ContractList.optional(),
  ensures: ContractList.optional(),
  properties: ContractList.optional(),
  model: z.array(GflNode).min(1).max(100),
});
export type GflWorkflow = z.infer<typeof GflWorkflow>;

/** GFL writes names as `.name` and keywords as `:word`; Kado takes either form. */
export const gflName = (s: string): string => s.replace(/^[.:]/, "");

/** The key a swimlane is looked up by: the name as an author would type it. */
export const swimlaneKey = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-/, "")
    .replace(/-$/, "");

/** A swimlane: the role, its name as written, and who holds it. */
export interface Lane {
  readonly role: string;
  readonly name: string;
  readonly people: ReadonlyArray<string>;
}

/** An edge out of a step. Edges out of a decision carry the outcome label. */
export interface WorkflowEdge {
  /** The diagram's outcome label: the port (`yes`) or its `<port>-label`. */
  readonly label?: string;
  readonly to: string;
}

/** One node of a workflow's diagram, as Kado reads it. */
export interface WorkflowStep {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly kind: StepKind;
  /** The swimlane: a role, never a login. */
  readonly role?: string;
  readonly variables?: Readonly<Record<string, JsonValue>>;
  readonly action?: GflNodeAction;
  readonly actions?: ReadonlyArray<GflNodeAction>;
  readonly requires?: ReadonlyArray<string>;
  readonly ensures?: ReadonlyArray<string>;
  readonly properties?: ReadonlyArray<string>;
  readonly diagram?: string;
  readonly next: ReadonlyArray<WorkflowEdge>;
}

/** Who runs a workflow's diagram. */
export const WorkflowEngine = z.discriminatedUnion("kind", [
  /** Kado's own task lifecycle: the existing coding path. */
  z.strictObject({ kind: z.literal("kado") }),
  /** A provider outside Kado, through the contract below. */
  z.strictObject({
    kind: z.literal("provider"),
    provider: Slug,
    /** The provider's id for it; the workflow's name when left out. */
    workflow: Slug.optional(),
    inputs: WorkflowInputs,
  }),
]);
export type WorkflowEngine = z.infer<typeof WorkflowEngine>;

/**
 * The diagram's own `variables` carry what GFL has no field for. This is
 * Kado's only extension: `.engine` (`kado` or `provider`), `.provider`,
 * `.provider-workflow` and one `.input-<name>` per start input.
 */
export const ENGINE_VARIABLES = {
  engine: ".engine",
  provider: ".provider",
  providerWorkflow: ".provider-workflow",
  inputPrefix: ".input-",
} as const;

/** The artifact formats an output may name. */
const ARTIFACT_FORMATS = ["markdown", "text", "json"] as const;

/** Structural fields of a GFL workflow object, without delivery outputs or engine. */
export interface ReadGflStructure {
  readonly lanes: ReadonlyArray<Lane>;
  readonly start: string;
  readonly steps: ReadonlyArray<WorkflowStep>;
  /** Raw GFL variables from the diagram, for workflow-specific policy knobs. */
  readonly variables?: Readonly<Record<string, JsonValue>>;
  readonly requires?: ReadonlyArray<string>;
  readonly ensures?: ReadonlyArray<string>;
  readonly properties?: ReadonlyArray<string>;
}

/** A GFL workflow object read into the shape Kado runs. */
export interface ReadWorkflow extends ReadGflStructure {
  readonly engine: WorkflowEngine;
  readonly expected: ExpectedResult;
}

type GflScalar = z.infer<typeof GflScalarValue>;

const decodeScalar = (
  name: string,
  value: JsonValue,
): { value: GflScalar } | { error: string } => {
  const parsed = GflScalarValue.safeParse(value);

  if (!parsed.success) {
    return {
      error: `variable "${name}" must be a string, number, or boolean`,
    };
  }

  const text = z.string().safeParse(parsed.data);

  return {
    value: text.success
      ? gflKeyword(unquoteGflLiteral(text.data))
      : parsed.data,
  };
};

const readVariable = (
  vars: Readonly<Record<string, JsonValue>>,
  key: string,
): { value: string | undefined } | { error: string } => {
  const target = gflName(key);

  if (!Object.hasOwn(vars, target) || vars[target] === undefined) {
    return { value: undefined };
  }

  const decoded = decodeScalar(target, vars[target]);

  return "error" in decoded ? decoded : { value: String(decoded.value) };
};

const readProviderInputs = (
  vars: Readonly<Record<string, JsonValue>>,
): { inputs: WorkflowInputs } | { error: string } => {
  const prefix = gflName(ENGINE_VARIABLES.inputPrefix);
  const raw: Record<string, GflScalar> = {};

  const error = Object.entries(vars)
    .filter(([name]) => name.startsWith(prefix))
    .map(([name, value]) => {
      const decoded = decodeScalar(name, value);

      if ("error" in decoded) {
        return decoded.error;
      }

      raw[name.slice(prefix.length)] = decoded.value;

      return undefined;
    })
    .find((message) => message !== undefined);

  if (error !== undefined) {
    return { error };
  }

  const validated = WorkflowInputs.safeParse(raw);

  return validated.success
    ? { inputs: validated.data }
    : {
        error: `invalid workflow inputs: ${validated.error.issues[0]?.message ?? "invalid"}`,
      };
};

const validProviderName = (provider: string | undefined): string | undefined =>
  provider && Slug.safeParse(provider).success ? provider : undefined;

const readProviderEngine = (
  w: GflWorkflow,
  vars: Readonly<Record<string, JsonValue>>,
  provider: string | undefined,
): WorkflowEngine | { error: string } => {
  const validProvider = validProviderName(provider);

  if (!validProvider) {
    return {
      error: `"${w.key}" runs on a provider, so it needs a .provider`,
    };
  }

  const parsedInputs = readProviderInputs(vars);

  if ("error" in parsedInputs) {
    return parsedInputs;
  }

  const pwVar = readVariable(vars, ENGINE_VARIABLES.providerWorkflow);

  if ("error" in pwVar) {
    return pwVar;
  }

  return pwVar.value
    ? {
        kind: "provider",
        provider: validProvider,
        workflow: pwVar.value,
        inputs: parsedInputs.inputs,
      }
    : {
        kind: "provider",
        provider: validProvider,
        inputs: parsedInputs.inputs,
      };
};

/**
 * Read the structural part of a GFL workflow object: its swimlanes, steps, edges,
 * start step, and diagram-level variables/contracts, without requiring delivery
 * `outputs` or `.engine`.
 */
export const readGflStructure = (
  w: GflWorkflow,
): ReadGflStructure | { error: string } => {
  for (const l of w.swimlanes ?? []) {
    if ("contact" in l || "contacts" in l) {
      return {
        error: `swimlane "${l.name}" names people; a swimlane is a role, and who holds it is set in the registry's holders`,
      };
    }
  }
  const lanes: Lane[] = (w.swimlanes ?? []).map((l) => ({
    role: swimlaneKey(l.name),
    name: l.name,
    people: [],
  }));
  const roles = new Set(lanes.map((l) => l.role));
  const ids = w.model.map((n) => n.id);
  const steps: WorkflowStep[] = [];
  for (const [i, n] of w.model.entries()) {
    if (ids.indexOf(n.id) !== i) return { error: `step "${n.id}" is repeated` };
    const kind = StepKind.safeParse(n.type);
    if (!kind.success) {
      return {
        error: `step "${n.id}" is a [${n.type}], which Kado can't run (it runs ${STEP_KINDS.join(", ")})`,
      };
    }
    if ("lane" in n && n.lane !== undefined) {
      return {
        error: `step "${n.id}" uses legacy "lane"; use "swimlane" instead`,
      };
    }

    const role = n.swimlane ? swimlaneKey(n.swimlane) : undefined;
    if (role && roles.size && !roles.has(role)) {
      return {
        error: `step "${n.id}" is in swimlane "${n.swimlane}", which "${w.key}" doesn't declare`,
      };
    }
    const edges = n.edges ?? [];
    if (kind.data === "milestone" && edges.length > 0) {
      return {
        error: `milestone "${n.id}" ends the workflow, so it has no edges`,
      };
    }
    if (kind.data !== "decision" && edges.length > 1) {
      return { error: `only a decision can choose between edges ("${n.id}")` };
    }
    const next: WorkflowEdge[] = [];
    for (const e of edges) {
      if (!ids.includes(e.target)) {
        return {
          error: `step "${n.id}" goes to "${e.target}", which isn't a step`,
        };
      }
      if (kind.data !== "decision") {
        next.push({ to: e.target });
        continue;
      }
      if (!e.label) {
        return {
          error: `decision "${n.id}" needs a yes, no or maybe on each edge`,
        };
      }
      const label = n[`${e.label}-label`] ?? e.label;
      if (next.some((x) => x.label?.toLowerCase() === label.toLowerCase())) {
        return { error: `"${n.id}" has two edges labelled "${label}"` };
      }
      next.push({ label, to: e.target });
    }
    const step: {
      -readonly [K in keyof WorkflowStep]: WorkflowStep[K];
    } = {
      id: n.id,
      title: n.title,
      kind: kind.data,
      next,
    };
    if (n.description) {
      step.description = n.description;
    }
    if (role) {
      step.role = role;
    }
    if (n.variables) {
      step.variables = n.variables;
    }
    if (n.action) {
      step.action = n.action;
    }
    if (n.actions) {
      step.actions = n.actions;
    }
    if (n.requires) {
      step.requires = n.requires;
    }
    if (n.ensures) {
      step.ensures = n.ensures;
    }
    if (n.properties) {
      step.properties = n.properties;
    }
    if (n.diagram) {
      step.diagram = n.diagram;
    }
    steps.push(step);
  }
  if (steps.length === 0) {
    return { error: `"${w.key}" has no steps` };
  }
  const result: {
    -readonly [K in keyof ReadGflStructure]: ReadGflStructure[K];
  } = {
    lanes,
    start: steps[0].id,
    steps,
  };
  if (w.variables) {
    result.variables = w.variables;
  }
  if (w.requires) {
    result.requires = w.requires;
  }
  if (w.ensures) {
    result.ensures = w.ensures;
  }
  if (w.properties) {
    result.properties = w.properties;
  }
  return result;
};

/**
 * Read a GFL workflow object: its swimlanes, steps, expected result and engine.
 * Returns what's wrong with it when Kado can't run it, naming the node.
 */
export const readGfl = (w: GflWorkflow): ReadWorkflow | { error: string } => {
  const structure = readGflStructure(w);
  if ("error" in structure) {
    return structure;
  }

  const outputs = Object.entries(w.outputs ?? {}).map(
    ([k, v]) => [gflName(k), gflKeyword(unquoteGflLiteral(v))] as const,
  );
  if (outputs.length !== 1) {
    return {
      error: `"${w.key}" must declare one output: .code, or the artifact it returns, such as .design-brief: :markdown`,
    };
  }
  const [kind, format] = outputs[0];
  let expected: ExpectedResult;
  if (kind === "code") {
    expected = { kind: "code" };
  } else {
    const slug = Slug.safeParse(kind);
    const fmt = z.enum(ARTIFACT_FORMATS).safeParse(format);
    if (!slug.success || !fmt.success) {
      return {
        error: `output ".${kind}" must be an artifact format: ${ARTIFACT_FORMATS.join(", ")}`,
      };
    }
    expected = { kind: "artifact", artifact: kind, format: fmt.data };
  }

  const vars = normalizeGflVars(w.variables);
  const providerVar = readVariable(vars, ENGINE_VARIABLES.provider);

  if ("error" in providerVar) {
    return providerVar;
  }

  const engineVar = readVariable(vars, ENGINE_VARIABLES.engine);

  if ("error" in engineVar) {
    return engineVar;
  }

  const provider = providerVar.value;
  const engineName = engineVar.value ?? (provider ? "provider" : "kado");
  let engine: WorkflowEngine;

  if (engineName === "kado") {
    engine = { kind: "kado" };
  } else if (engineName === "provider") {
    const resolved = readProviderEngine(w, vars, provider);

    if ("error" in resolved) {
      return resolved;
    }

    engine = resolved;
  } else {
    return { error: `engine "${engineName}" is neither kado nor provider` };
  }
  return {
    ...structure,
    engine,
    expected,
  };
};

/**
 * Write a GFL workflow object from a short outline, for code that registers
 * workflows. A decision's edge labels go on GFL's `yes`, `no` and `maybe`
 * ports, in that order, renamed with `<port>-label` when they are anything
 * else; a decision has at most three outcomes.
 */
export const gflWorkflow = (input: {
  key: string;
  title?: string;
  /** The swimlanes (roles), by name. */
  lanes?: ReadonlyArray<string>;
  result?: ExpectedResult;
  engine?: WorkflowEngine;
  requires?: ReadonlyArray<string>;
  ensures?: ReadonlyArray<string>;
  properties?: ReadonlyArray<string>;
  steps: ReadonlyArray<{
    id: string;
    title: string;
    description?: string;
    kind?: StepKind;
    /** A swimlane's name. */
    role?: string;
    variables?: Readonly<Record<string, JsonValue>>;
    action?: GflNodeAction;
    actions?: ReadonlyArray<GflNodeAction>;
    requires?: ReadonlyArray<string>;
    ensures?: ReadonlyArray<string>;
    properties?: ReadonlyArray<string>;
    diagram?: string;
    next?: ReadonlyArray<{ label?: string; to: string }>;
  }>;
}): GflWorkflow => {
  const variables: Record<string, JsonValue> = {};
  const engine = input.engine;
  if (engine?.kind === "kado") variables[ENGINE_VARIABLES.engine] = "kado";
  if (engine?.kind === "provider") {
    variables[ENGINE_VARIABLES.provider] = engine.provider;
    if (engine.workflow) {
      variables[ENGINE_VARIABLES.providerWorkflow] = engine.workflow;
    }
    for (const [k, v] of Object.entries(engine.inputs ?? {})) {
      variables[`${ENGINE_VARIABLES.inputPrefix}${k}`] = v;
    }
  }
  return {
    type: "blueprint",
    key: input.key,
    ...(input.title ? { title: input.title } : {}),
    ...(input.lanes
      ? {
          swimlanes: input.lanes.map((name) => ({ name })),
        }
      : {}),
    ...(input.result
      ? {
          outputs:
            input.result.kind === "code"
              ? { ".code": ":change" }
              : { [`.${input.result.artifact}`]: `:${input.result.format}` },
        }
      : {}),
    ...(Object.keys(variables).length ? { variables } : {}),
    ...(input.requires ? { requires: [...input.requires] } : {}),
    ...(input.ensures ? { ensures: [...input.ensures] } : {}),
    ...(input.properties ? { properties: [...input.properties] } : {}),
    model: input.steps.map((s) => {
      const node: GflNode = {
        id: s.id,
        type: s.kind ?? "task",
        title: s.title,
        ...(s.description ? { description: s.description } : {}),
        ...(s.role ? { swimlane: s.role } : {}),
        ...(s.variables ? { variables: { ...s.variables } } : {}),
        ...(s.action ? { action: s.action } : {}),
        ...(s.actions ? { actions: [...s.actions] } : {}),
        ...(s.requires ? { requires: [...s.requires] } : {}),
        ...(s.ensures ? { ensures: [...s.ensures] } : {}),
        ...(s.properties ? { properties: [...s.properties] } : {}),
        ...(s.diagram ? { diagram: s.diagram } : {}),
      };
      const next = s.next ?? [];
      if (next.length) {
        const ports = [...GFL_PORTS];
        node.edges = next.map((e) => {
          if (!e.label) return { target: e.to };
          const port = ports.includes(e.label as GflPort)
            ? (e.label as GflPort)
            : ports.find((p) => !next.some((x) => x.label === p))!;
          if (port !== e.label) node[`${port}-label`] = e.label;
          ports.splice(ports.indexOf(port), 1);
          return { target: e.to, label: port };
        });
      }
      return node;
    }),
  };
};

/** One immutable version of a workflow: a GFL workflow object. */
export const WorkflowVersion = z
  .strictObject({
    version: z.string().min(1).max(64),
    /** The stored object. */
    workflow: GflWorkflow.optional(),
    /**
     * Or the workflow as GFL text, for a build that can read it (the hosted
     * one). Reading it stores the object here instead of the text.
     */
    gfl: z.string().min(1).max(500_000).optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.workflow === !v.gfl) {
      ctx.addIssue({
        code: "custom",
        message: `version "${v.version}" needs either a workflow object or gfl text`,
      });
    }
    if (v.workflow) {
      const read = readGfl(v.workflow);
      if ("error" in read) {
        ctx.addIssue({
          code: "custom",
          message: `version "${v.version}": ${read.error}`,
        });
      }
    }
  });
export type WorkflowVersion = z.infer<typeof WorkflowVersion>;

/** A workflow in the organization's registry. */
export const WorkflowDefinition = z
  .strictObject({
    name: Slug,
    title: z.string().max(100).optional(),
    /** The version new runs pin; the last listed when left out. */
    current: z.string().min(1).optional(),
    versions: z.array(WorkflowVersion).min(1).max(100),
    /**
     * Who holds each role, keyed by swimlane (its name as `swimlaneKey` writes it).
     * Kado config beside the stored workflow: logins stay out of the GFL
     * object. A role with no entry can be filled by any org member.
     */
    holders: z
      .record(z.string().min(1).max(100), z.array(z.string().min(1)).max(100))
      .optional(),
  })
  .superRefine((w, ctx) => {
    for (const role of Object.keys(w.holders ?? {})) {
      if (role !== swimlaneKey(role)) {
        ctx.addIssue({
          code: "custom",
          message: `holders key "${role}" should be the swimlane as "${swimlaneKey(role)}"`,
        });
      }
    }
    const versions = w.versions.map((v) => v.version);
    versions.forEach((v, i) => {
      if (versions.indexOf(v) !== i) {
        ctx.addIssue({ code: "custom", message: `version "${v}" is repeated` });
      }
    });
    if (w.current && !versions.includes(w.current)) {
      ctx.addIssue({
        code: "custom",
        message: `current version "${w.current}" isn't listed`,
      });
    }
  });
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

/**
 * An organization's workflow registry. Who holds a role is each workflow's
 * `holders`, keyed by swimlane, beside the stored versions.
 */
export const OrgWorkflows = z
  .strictObject({
    workflows: z.array(WorkflowDefinition).max(100).default([]),
  })
  .superRefine((o, ctx) => {
    const names = o.workflows.map((w) => w.name.toLowerCase());
    names.forEach((n, i) => {
      if (names.indexOf(n) !== i) {
        ctx.addIssue({
          code: "custom",
          message: `workflow "${n}" is repeated`,
        });
      }
    });
  });
export type OrgWorkflows = z.infer<typeof OrgWorkflows>;

/**
 * A board's use of the registry: the workflow it names, and which step each
 * column stands for. The board holds no definition.
 */
const boardWorkflowFields = {
  name: Slug,
  /** Pin a version; left out, the workflow's current one at run start. */
  version: z.string().min(1).max(64).optional(),
  /** Column name to step id. */
  columns: z.record(z.string().min(1), StepId).default({}),
};
export const BoardWorkflow = z.strictObject(boardWorkflowFields);
/** BoardWorkflow as read back from storage: unknown keys are stripped. */
export const StoredBoardWorkflow = z.object(boardWorkflowFields);
export type BoardWorkflow = z.infer<typeof BoardWorkflow>;

/** The workflow a version of the registry resolved to, pinned for a run. */
export interface ResolvedWorkflow extends ReadWorkflow {
  readonly name: string;
  readonly version: string;
}

export const resolveVersion = (
  def: WorkflowDefinition,
  version?: string,
): ResolvedWorkflow | undefined => {
  const v = version
    ? def.versions.find((x) => x.version === version)
    : (def.versions.find((x) => x.version === def.current) ??
      def.versions[def.versions.length - 1]);
  if (!v?.workflow) return undefined;
  const read = readGfl(v.workflow);
  if ("error" in read) return undefined;
  const lanes = read.lanes.map((l) => ({
    ...l,
    people: def.holders?.[l.role] ?? [],
  }));
  return {
    name: def.name,
    version: v.version,
    ...read,
    lanes,
  };
};

export const stepOf = (
  workflow: Pick<ResolvedWorkflow, "steps">,
  id: string | undefined,
): WorkflowStep | undefined => workflow.steps.find((s) => s.id === id);

/** The outcome labels a step's edges offer. */
export const outcomesOf = (
  workflow: Pick<ResolvedWorkflow, "steps">,
  id: string | undefined,
): string[] =>
  (stepOf(workflow, id)?.next ?? []).flatMap((e) => (e.label ? [e.label] : []));

/** Whether any step of the workflow waits for a person's decision. */
export const hasDecision = (workflow: Pick<ResolvedWorkflow, "steps">) =>
  workflow.steps.some((s) => s.kind === "decision");

/** A role's display name: its swimlane's, else its id in words. */
export const roleName = (
  workflow: Pick<ResolvedWorkflow, "lanes">,
  role: string,
) => {
  const own = workflow.lanes.find((l) => l.role === role)?.name;
  if (own) return own;
  const words = role.replace(/[-_.]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Who holds a role: the workflow's holders for its swimlane. Empty means any org member. */
export const roleHolders = (
  workflow: Pick<ResolvedWorkflow, "lanes">,
  role: string,
): ReadonlyArray<string> =>
  workflow.lanes.find((l) => l.role === role)?.people ?? [];

/** The label prefix a card uses to pick its workflow: `workflow:<name>`. */
export const WORKFLOW_LABEL_PREFIX = "workflow:";

/** The workflow a card's labels pick, if any. */
export const workflowPick = (
  labels: ReadonlyArray<string>,
): string | undefined => {
  for (const label of labels) {
    const l = label.trim();
    if (l.toLowerCase().startsWith(WORKFLOW_LABEL_PREFIX)) {
      const name = l.slice(WORKFLOW_LABEL_PREFIX.length).trim();
      if (name) return name;
    }
  }
  return undefined;
};

/** The columns a board's workflow names, so a board can be checked. */
export const workflowColumns = (workflow: BoardWorkflow): string[] =>
  Object.keys(workflow.columns);

// Provider contract ------------------------------------------------------

export const PROVIDER_OPERATIONS = [
  "start",
  "inspect",
  "resume",
  "cancel",
] as const;
export type ProviderOperation = (typeof PROVIDER_OPERATIONS)[number];

/**
 * What a provider says it can do, from `capabilities()`. Kado checks a
 * binding against it before starting anything, so a board naming a workflow
 * version the provider lacks is refused up front.
 */
export const ProviderCapabilities = z.strictObject({
  contract: z.literal(WORKFLOW_CONTRACT_VERSION),
  provider: Slug,
  operations: z.array(z.enum(PROVIDER_OPERATIONS)).min(1),
  workflows: z
    .array(
      z.strictObject({
        id: Slug,
        versions: z.array(z.string().min(1)).min(1),
        results: z.array(WorkflowResult).min(1),
        /** Artifact kinds it returns, when its results include artifacts. */
        artifacts: z.array(Slug).default([]),
        /** It can wait for a person's approval and continue (resume). */
        resumable: z.boolean().default(false),
      }),
    )
    .min(1),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

/** Why a workflow can't run on its provider, or undefined when it can. */
export const bindingProblem = (
  workflow: Pick<ResolvedWorkflow, "name" | "version" | "engine" | "expected">,
  caps: ProviderCapabilities,
  opts: { approval?: boolean } = {},
): string | undefined => {
  if (workflow.engine.kind !== "provider") return "it has no provider";
  const binding = {
    provider: workflow.engine.provider,
    workflow: workflow.engine.workflow ?? workflow.name,
    version: workflow.version,
    expected: workflow.expected,
  };
  if (caps.provider !== binding.provider) {
    return `provider "${caps.provider}" is not "${binding.provider}"`;
  }
  for (const op of ["start", "inspect"] as const) {
    if (!caps.operations.includes(op)) return `provider can't ${op}`;
  }
  const wf = caps.workflows.find((w) => w.id === binding.workflow);
  if (!wf) return `provider has no workflow "${binding.workflow}"`;
  if (!wf.versions.includes(binding.version)) {
    return `workflow "${binding.workflow}" has no version "${binding.version}" (has ${wf.versions.join(", ")})`;
  }
  if (!wf.results.includes(binding.expected.kind)) {
    return `workflow "${binding.workflow}" doesn't return ${binding.expected.kind}`;
  }
  if (
    binding.expected.kind === "artifact" &&
    wf.artifacts.length > 0 &&
    !wf.artifacts.includes(binding.expected.artifact)
  ) {
    return `workflow "${binding.workflow}" doesn't return a ${binding.expected.artifact}`;
  }
  if (opts.approval && (!wf.resumable || !caps.operations.includes("resume"))) {
    return `workflow "${binding.workflow}" can't resume after approval`;
  }
  return undefined;
};

export const RUN_STATUSES = [
  "running",
  /** Stopped for a person's approval; resume continues it. */
  "waiting_for_approval",
  "succeeded",
  "failed",
  "canceled",
] as const;
export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;

export const isRunFinal = (s: RunStatus): boolean =>
  s === "succeeded" || s === "failed" || s === "canceled";

/**
 * What a run returns when its result isn't a code change. This is the
 * generic `Artifact` contract, named for the provider contract; a card
 * expecting an artifact never leads to a branch or pull request.
 */
export const WorkflowArtifact = Artifact;
export type WorkflowArtifact = Artifact;

/**
 * What a run record keeps, so it stays well under DynamoDB's 400 KB item
 * limit: the newest artifacts and evidence, each artifact's content cut to a
 * length, and the newest events.
 */
export const RUN_LIMITS = {
  artifacts: 5,
  artifactContent: 40_000,
  evidence: 20,
  events: 200,
} as const;

/** Cut text to `max` characters, saying so. */
export const clip = (text: string, max: number, note = "…(cut)"): string =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.max(0, max - note.length))}${note}`;

/** Proof of what the run did: a log, a check, a link. */
export const WorkflowEvidence = z.strictObject({
  id: z.string().min(1).max(100),
  summary: z.string().max(2_000),
  url: z.url().optional(),
});
export type WorkflowEvidence = z.infer<typeof WorkflowEvidence>;

/** A code result: where the change is, for the existing pull request path. */
export const WorkflowChange = z.strictObject({
  /** The branch the change is on; absent when the result names no branch. */
  branch: z.string().min(1).optional(),
  commit: z.string().min(7),
});
export type WorkflowChange = z.infer<typeof WorkflowChange>;

/** What `inspect` returns, and what a provider pushes when it reports. */
export const RunReport = z.strictObject({
  runId: z.string().min(1).max(200),
  status: RunStatus,
  /** The workflow version that actually ran. */
  version: z.string().min(1),
  /** Counts up with each report, so an old one can't undo a newer one. */
  sequence: z.int().min(0),
  /**
   * The diagram step the run is at. A run waiting for approval is at a
   * decision step, and the decision's outcomes are that step's edge labels.
   */
  step: StepId.optional(),
  artifacts: z.array(WorkflowArtifact).default([]),
  evidence: z.array(WorkflowEvidence).default([]),
  change: WorkflowChange.optional(),
  message: z.string().max(2_000).optional(),
});
export type RunReport = z.infer<typeof RunReport>;

export const ProviderStartRequest = z.strictObject({
  /** The same key always starts the same run: a retry returns it. */
  idempotencyKey: z.string().min(1).max(200),
  workflow: Slug,
  /** The version pinned for this run. */
  version: z.string().min(1),
  inputs: WorkflowInputs,
  /** The swimlane of the step the run starts at. */
  role: z.string().min(1).max(100).optional(),
  /** The step to start at. */
  step: StepId.optional(),
  expected: ExpectedResult,
  /** The card: its stable id on its board. */
  card: z.string().min(1),
});
export type ProviderStartRequest = z.infer<typeof ProviderStartRequest>;

export const ProviderResumeRequest = z.strictObject({
  runId: z.string().min(1),
  /** The same key resumes once. */
  idempotencyKey: z.string().min(1).max(200),
  /** The label of the diagram edge the person chose. */
  outcome: z.string().min(1).max(40),
  feedback: z.string().max(10_000).optional(),
});
export type ProviderResumeRequest = z.infer<typeof ProviderResumeRequest>;

/**
 * What a provider implements. `start` and `resume` must be idempotent on
 * their key; `cancel` on a finished run is a no-op returning its report.
 */
export interface WorkflowProvider {
  capabilities(): Promise<ProviderCapabilities>;
  start(request: ProviderStartRequest): Promise<RunReport>;
  inspect(runId: string): Promise<RunReport>;
  resume(request: ProviderResumeRequest): Promise<RunReport>;
  cancel(runId: string): Promise<RunReport>;
}

// Run record -------------------------------------------------------------

/** Effects Kado performs for a run, each at most once. */
export type RunEffect =
  /** Show where the run is: say the step and move the card to its column. */
  | "project_step"
  /** Ask the step's role to decide. */
  | "request_review"
  /** Open a pull request for a code result. Never done for artifacts. */
  | "open_pull_request"
  /** Say the run failed or was canceled. */
  | "report_ending"
  /** Post the finished artifact on the card. */
  | "publish_artifact";

/**
 * What a run's history records, named close to RFC 048's run events. An
 * event never changes once recorded.
 */
export const RUN_EVENT_TYPES = [
  "step.started",
  "step.completed",
  "decision.made",
  "wait.resolved",
  "artifact.produced",
  "run.finished",
] as const;
export const RunEventType = z.enum(RUN_EVENT_TYPES);
export type RunEventType = z.infer<typeof RunEventType>;

export const WorkflowRunEvent = z.strictObject({
  /** Stable for the same fact, so a duplicate report adds nothing. */
  id: z.string().min(1).max(300),
  type: RunEventType,
  /** The run's key. */
  run: z.string().min(1),
  workflow: z.string().min(1),
  /** The workflow version the run is pinned to. */
  version: z.string().min(1),
  step: z.string().optional(),
  /** The swimlane that acted: the step's role. */
  role: z.string().optional(),
  /** Who acted: a login for a decision, else `provider:<name>`. */
  actor: z.string().min(1),
  /** The edge label chosen, on `decision.made`. */
  outcome: z.string().optional(),
  /** The artifact's id, on `artifact.produced`. */
  artifact: z.string().optional(),
  /** The run's status, on `run.finished`. */
  status: RunStatus.optional(),
  at: z.string().min(1),
});
export type WorkflowRunEvent = z.infer<typeof WorkflowRunEvent>;

/** What Kado keeps about a run on a card. */
export interface WorkflowRunRecord {
  /** Derived from the card, workflow and start step, so a restart finds it. */
  readonly key: string;
  readonly card: string;
  /** The workflow as pinned when the run started. */
  readonly workflow: ResolvedWorkflow;
  readonly inputs: WorkflowInputs;
  /** The step the run began at. */
  readonly startStep: string;
  /** The step the run is at now, as the provider last reported. */
  readonly step?: string;
  /** Step id to the board column it stands for, pinned at start. */
  readonly columns: Readonly<Record<string, string>>;
  /** The provider's run id. */
  readonly externalRunId: string;
  /** The version the provider reports it ran. */
  readonly version: string;
  readonly status: RunStatus;
  readonly sequence: number;
  readonly artifacts: ReadonlyArray<WorkflowArtifact>;
  readonly evidence: ReadonlyArray<WorkflowEvidence>;
  readonly change?: WorkflowChange;
  /** The run's history, oldest first. */
  readonly events: ReadonlyArray<WorkflowRunEvent>;
  /** Effects already done (or begun: see the runner), by key. */
  readonly effects: ReadonlyArray<string>;
  /** How many decisions people have made on it. */
  readonly resumes: number;
  /** The board the card is on, when it is on one. */
  readonly board?: string;
  /**
   * Where the card lives on its surface (a GitHub issue's owner, repo and
   * number), so effects can reach it after a restart.
   */
  readonly surface?: Readonly<Record<string, string | number>>;
  /** When the review was asked for; a decision older than this is stale. */
  readonly reviewRequestedAt?: string;
}

/** The step a waiting run is stopped at, when a person's decision is wanted. */
export const pendingDecision = (
  record: WorkflowRunRecord,
): WorkflowStep | undefined => {
  if (record.status !== "waiting_for_approval") return undefined;
  const step = stepOf(record.workflow, record.step);
  return step?.kind === "decision" ? step : undefined;
};

/** Whether a person's decision is wanted. */
export const awaitingReview = (record: WorkflowRunRecord): boolean =>
  pendingDecision(record) !== undefined;

export const runKey = (card: string, workflow: string, startStep: string) =>
  `${card}|${workflow}|${startStep}`;

/** The keys effects are recorded under, so repeats are recognised. */
export const effectKey = (effect: RunEffect, record: WorkflowRunRecord) =>
  effect === "request_review"
    ? `request_review:${record.resumes}`
    : effect === "project_step"
      ? `step:${record.step}:${record.sequence}`
      : effect;

const actorOf = (record: WorkflowRunRecord) =>
  record.workflow.engine.kind === "provider"
    ? `provider:${record.workflow.engine.provider}`
    : "kado";

/** An event for a run at a step, with the step's swimlane as its role. */
export const runEvent = (
  record: WorkflowRunRecord,
  type: RunEventType,
  id: string,
  at: string,
  extra: Partial<WorkflowRunEvent> & { actor?: string } = {},
): WorkflowRunEvent => {
  const step = extra.step ?? record.step;
  return {
    id: `${type}:${id}`,
    type,
    run: record.key,
    workflow: record.workflow.name,
    version: record.workflow.version,
    ...(step ? { step } : {}),
    ...(stepOf(record.workflow, step)?.role
      ? { role: stepOf(record.workflow, step)!.role }
      : {}),
    actor: actorOf(record),
    at,
    ...extra,
  };
};

/** Add events not yet recorded; an event is recorded once by its id. */
export const withEvents = (
  record: WorkflowRunRecord,
  add: ReadonlyArray<WorkflowRunEvent>,
): WorkflowRunRecord => {
  const seen = new Set(record.events.map((e) => e.id));
  const fresh = add.filter((e) => !seen.has(e.id));
  return fresh.length
    ? {
        ...record,
        events: [...record.events, ...fresh].slice(-RUN_LIMITS.events),
      }
    : record;
};

/**
 * Fold a provider's report into the record. A report with a sequence at or
 * below the last one seen (a duplicate, or one that arrived late) changes
 * nothing, and a finished run stays finished. Artifacts and evidence merge by
 * id. The history gains the events the report shows: a step started or
 * completed, a wait resolved, an artifact produced, the run finished.
 * Returns the new record and whether anything changed.
 */
export const applyReport = (
  record: WorkflowRunRecord,
  report: RunReport,
  at: string = new Date().toISOString(),
): { record: WorkflowRunRecord; changed: boolean } => {
  if (report.runId !== record.externalRunId) return { record, changed: false };
  if (report.sequence <= record.sequence) return { record, changed: false };
  if (isRunFinal(record.status)) return { record, changed: false };
  const merge = <T extends { id: string }>(old: ReadonlyArray<T>, add: T[]) => {
    const byId = new Map(old.map((x) => [x.id, x]));
    for (const x of add) byId.set(x.id, x);
    return [...byId.values()];
  };
  const moved = report.step ?? record.step;
  const next: WorkflowRunRecord = {
    ...record,
    status: report.status,
    version: report.version,
    sequence: report.sequence,
    step: moved,
    artifacts: merge(record.artifacts, report.artifacts)
      .slice(-RUN_LIMITS.artifacts)
      .map((a) =>
        a.content === undefined
          ? a
          : {
              ...a,
              content: clip(
                a.content,
                RUN_LIMITS.artifactContent,
                "\n\n…(cut: the run record keeps the first part)",
              ),
            },
      ),
    evidence: merge(record.evidence, report.evidence).slice(
      -RUN_LIMITS.evidence,
    ),
    change: report.change ?? record.change,
  };
  const seq = String(report.sequence);
  const events: WorkflowRunEvent[] = [];
  if (record.step && record.step !== moved) {
    events.push(
      runEvent(record, "step.completed", `${record.step}:${seq}`, at, {
        step: record.step,
      }),
    );
    if (stepOf(record.workflow, record.step)?.kind === "wait") {
      events.push(
        runEvent(record, "wait.resolved", `${record.step}:${seq}`, at, {
          step: record.step,
        }),
      );
    }
  }
  if (moved && moved !== record.step) {
    events.push(runEvent(next, "step.started", `${moved}:${seq}`, at));
  }
  const known = new Set(record.artifacts.map((a) => a.id));
  for (const a of report.artifacts) {
    if (!known.has(a.id)) {
      events.push(
        runEvent(next, "artifact.produced", `${a.id}`, at, { artifact: a.id }),
      );
    }
  }
  if (isRunFinal(report.status)) {
    if (moved && report.status === "succeeded") {
      events.push(runEvent(next, "step.completed", `${moved}:${seq}`, at));
    }
    events.push(
      runEvent(next, "run.finished", "run", at, { status: report.status }),
    );
  }
  return { record: withEvents(next, events), changed: true };
};

/**
 * What Kado should do for a run in its current state, not yet filtered by
 * what's done. A card expecting an artifact never gets a pull request, even
 * if a provider reports a change.
 */
export const effectsFor = (record: WorkflowRunRecord): RunEffect[] => {
  const out: RunEffect[] = [];
  const artifactOnly = record.workflow.expected.kind === "artifact";
  if (
    record.step &&
    record.status !== "failed" &&
    record.status !== "canceled"
  ) {
    out.push("project_step");
  }
  if (pendingDecision(record)) out.push("request_review");
  if (record.status === "succeeded") {
    if (artifactOnly) {
      if (record.artifacts.length > 0) out.push("publish_artifact");
    } else if (record.change) {
      out.push("open_pull_request");
    }
  }
  if (record.status === "failed" || record.status === "canceled") {
    out.push("report_ending");
  }
  return out;
};

/**
 * Whether a finished run satisfies what the workflow expected: an artifact
 * run needs an artifact of the named kind, a code run needs a change.
 */
export const resultProblem = (
  record: WorkflowRunRecord,
): string | undefined => {
  if (record.status !== "succeeded") return undefined;
  const expected = record.workflow.expected;
  if (expected.kind === "code") {
    return record.change ? undefined : "the workflow returned no code change";
  }
  return record.artifacts.some((a) => a.kind === expected.artifact)
    ? undefined
    : `the workflow returned no ${expected.artifact}`;
};

/** The trigger and schedule types Kado reads from GFL trigger resources. */
export const TRIGGER_TYPES = ["diagram"] as const;
export const SCHEDULE_TYPES = ["interval"] as const;

/** A GFL `trigger` resource, read: when to start which diagram. */
export interface TriggerDefinition {
  readonly id: string;
  readonly name: string;
  readonly triggerType: (typeof TRIGGER_TYPES)[number];
  readonly active: boolean;
  readonly autoStart: boolean;
  readonly schedule: {
    readonly scheduleType: (typeof SCHEDULE_TYPES)[number];
    /** The interval as written, such as `daily` or `4h`. */
    readonly interval: string;
    readonly timezone?: string;
  };
  /** The id of the diagram the trigger starts. */
  readonly calls: string;
}

/** A trigger Kado didn't take: skipped (unsupported) or an error (bad target). */
export interface TriggerProblem {
  readonly trigger: string;
  readonly severity: "warning" | "error";
  readonly message: string;
}

/** A flag as GFL writes it: `true`, `"true"`, `:true`, or a bare line (read as null). */
const gflFlag = (o: Record<string, unknown>, key: string): boolean => {
  if (!(key in o)) return false;
  const v = o[key];
  if (v === null) {
    return true;
  }
  const parsed = GflBoolean.safeParse(v);

  return parsed.success ? parsed.data : false;
};

const validTimezone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const gflText = (v: unknown): string | undefined => {
  if (typeof v === "string") {
    const cleaned = gflKeyword(unquoteGflLiteral(v));

    return cleaned || undefined;
  }

  return typeof v === "number" ? String(v) : undefined;
};

/**
 * Read GFL trigger resources (as `@graphlabshq/gfl` parses them) into typed
 * definitions. `diagrams` are the ids of the diagrams in the same registry.
 * A trigger with an unsupported trigger-type or schedule-type, or one that is
 * malformed, is skipped with a warning; one that calls a diagram that isn't
 * there is skipped with an error, as is a repeat of an earlier accepted
 * trigger id (a skipped trigger doesn't reserve its id).
 * Neither stops the others being read.
 *
 * Raw shape, checked against `@graphlabshq/gfl` 0.1.0 (the card calls it
 * `@graphflow/gfl`): `key`, `title`, `trigger-type`, `active`, `auto-start`,
 * `schedule` and `calls`, with `:word` values left as written. That parser
 * only keeps a trigger's body when each flag is written `active: true`; a bare
 * `active` line ends the body, so the trigger arrives as just `key` and
 * `title` and is skipped here with a warning.
 */
export const readGflTriggers = (
  raw: ReadonlyArray<unknown>,
  diagrams: Iterable<string>,
): { triggers: TriggerDefinition[]; problems: TriggerProblem[] } => {
  const known = new Set(diagrams);
  const triggers: TriggerDefinition[] = [];
  const problems: TriggerProblem[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const o = (item && typeof item === "object" ? item : {}) as Record<
      string,
      unknown
    >;
    const id = gflText(o.key) ?? `#${i + 1}`;
    const skip = (message: string, severity: "warning" | "error" = "warning") =>
      problems.push({ trigger: id, severity, message });
    if (!gflText(o.key)) {
      skip("a trigger has no id; skipped");
      continue;
    }
    if (seen.has(id)) {
      skip(`trigger id ${id} is already used by an earlier trigger`, "error");
      continue;
    }
    const type = gflText(o["trigger-type"]);
    if (!(TRIGGER_TYPES as readonly string[]).includes(type ?? "")) {
      skip(
        `trigger-type ${type ? `:${type}` : "(none)"} isn't supported (Kado reads ${TRIGGER_TYPES.join(", ")}); skipped`,
      );
      continue;
    }
    const s =
      o.schedule && typeof o.schedule === "object"
        ? (o.schedule as Record<string, unknown>)
        : undefined;
    const scheduleType = gflText(s?.["schedule-type"]);
    if (!(SCHEDULE_TYPES as readonly string[]).includes(scheduleType ?? "")) {
      skip(
        `schedule-type ${scheduleType ? `:${scheduleType}` : "(none)"} isn't supported (Kado reads ${SCHEDULE_TYPES.join(", ")}); skipped`,
      );
      continue;
    }
    const interval = gflText(s?.interval);
    if (!interval) {
      skip("the schedule has no interval; skipped");
      continue;
    }
    const calls = gflText(o.calls);
    if (!calls) {
      skip("the trigger has no calls; skipped");
      continue;
    }
    if (!known.has(calls)) {
      skip(`calls :${calls}, which isn't a diagram in this registry`, "error");
      continue;
    }
    const timezone = gflText(s?.timezone);
    if (timezone && !validTimezone(timezone)) {
      skip(`timezone ${timezone} isn't a known time zone; skipped`);
      continue;
    }
    seen.add(id);
    triggers.push({
      id,
      name: typeof o.title === "string" ? o.title : id,
      triggerType: type as TriggerDefinition["triggerType"],
      active: gflFlag(o, "active"),
      autoStart: gflFlag(o, "auto-start"),
      schedule: {
        scheduleType:
          scheduleType as TriggerDefinition["schedule"]["scheduleType"],
        interval,
        ...(timezone ? { timezone } : {}),
      },
      calls,
    });
  }
  return { triggers, problems };
};

/** What `parseGfl` returns that matters here: diagrams and triggers. */
export interface GflRegistryLike {
  readonly diagrams?: ReadonlyArray<{ readonly key?: unknown }>;
  readonly triggers?: ReadonlyArray<unknown>;
}

/**
 * Read the triggers of a parsed GFL registry (the result of `parseGfl`),
 * checking each `calls` against the registry's own diagrams. The diagrams
 * themselves are read by `readGfl`, unchanged.
 */
export const readGflRegistryTriggers = (registry: GflRegistryLike) =>
  readGflTriggers(
    registry.triggers ?? [],
    (registry.diagrams ?? []).flatMap((d) =>
      typeof d.key === "string" ? [gflKeyword(unquoteGflLiteral(d.key))] : [],
    ),
  );
