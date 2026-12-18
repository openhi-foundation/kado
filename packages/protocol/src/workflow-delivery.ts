import { z } from "zod";
import type { BoardSettings, BoardState } from "./boards";
import {
  GflBoolean,
  gflKeyword,
  normalizeGflVars,
  readPrimaryStepAction,
  unquoteGflLiteral,
} from "./gfl-values";
import type { JsonValue } from "./messages";
import {
  gflName,
  swimlaneKey,
  resolveVersion,
  roleHolders,
  type GflNode,
  type GflPort,
  type OrgWorkflows,
  type ResolvedWorkflow,
  type WorkflowDefinition,
  workflowPick,
} from "./workflows";

/** The workflow unconfigured boards run: Kado's own software delivery. */
export const SOFTWARE_DELIVERY = "software-delivery";

/** Default maximum Lead PR review rounds before escalating to a person. */
export const DEFAULT_LEAD_MAX_ROUNDS = 3;

const BASE_UPDATES = ["failure", "behind", "never"] as const;
const CardSteps = z.partialRecord(
  z.enum(["queued", "working", "review", "testing", "stuck"]),
  z.string(),
);

/**
 * Runtime lifecycle policy derived from a resolved `software-delivery` GFL
 * workflow. Pinned on a task when work starts so editing the org's workflow
 * changes new runs without altering cards already in flight.
 */
export const DeliveryPolicy = z.object({
  /** Whether the Lead reviews PRs before asking a person. */
  leadReview: z.boolean(),
  /** Maximum rounds of Lead findings before escalating to a person (0 = always escalate). */
  leadMaxRounds: z.number(),
  /** Whether the Lead tries to answer worker questions/stops before escalating. */
  leadHandlesStops: z.boolean(),
  /** Whether the PM swimlane is active for grooming / check-ins. */
  pmGrooms: z.boolean(),
  /** Whether entering Testing runs automated QA. */
  qaOnTesting: z.boolean(),
  /** People configured to sign off on PRs (holders of the `reviewer` swimlane). */
  signOffHolders: z.array(z.string()).readonly(),
  /** When the update-base step brings a PR up to date with its base; `never` without that step. */
  baseUpdates: z.enum(BASE_UPDATES).default("failure"),
  /** Whether a PR with a required check that hasn't run stays a draft with nobody asked. */
  holdUnverified: z.boolean().default(true),
  /** Whether the full suite (`ready_checks`) must finish before people are asked, once the Lead reads PRs. */
  waitReadyChecks: z.boolean().default(true),
  /** What happens when the Lead can't read a PR for its budget: leave the PR to a person, or hold it. */
  leadBudgetSkip: z.enum(["ask", "hold"]).default("ask"),
  /** Whether a Jr Engineer's PR waits on the Reviewer, and a Sr Engineer takes over when it blocks. */
  juniorGate: z.boolean().default(false),
  /**
   * The step each board state's column maps to, from the workflow's
   * step-to-column map. Cards move only to states the workflow maps.
   * Absent on tasks pinned before the map was pinned: the built-in map.
   */
  cards: CardSteps.optional(),
});
export type DeliveryPolicy = z.infer<typeof DeliveryPolicy>;

/** When Kado brings a pull request up to date with its base. */
export type BaseUpdates = DeliveryPolicy["baseUpdates"];

/** What a PR does when the Lead can't read it for its budget. */
export type LeadBudgetSkip = DeliveryPolicy["leadBudgetSkip"];

/** Board states a delivery workflow drives, each with the step its column shows. */
export type CardSteps = z.infer<typeof CardSteps>;

/** The PR validation phases the board follows. */
export type CardPhase =
  | "unconfigured"
  | "unvalidated"
  | "draft_checks"
  | "ready_checks"
  | "failed"
  | "validated";

/** The built-in workflow's map: every state shown, by the built-in step ids' roles. */
export const DEFAULT_CARDS: CardSteps = {
  queued: "ready",
  working: "implement",
  review: "review",
  testing: "test",
  stuck: "implement",
};

/**
 * The board states the workflow's step-to-column map covers, each with its
 * step. `columns` maps step ids to column names; `boardColumns` names the
 * column of each board state. A state whose column maps no step isn't here.
 */
export const deliveryCards = (
  columns: Readonly<Record<string, string>>,
  boardColumns: Partial<Record<BoardState, string>> = {},
): CardSteps | undefined => {
  const stepOf = (state: BoardState) => {
    const column = boardColumns[state]?.toLowerCase();
    if (!column) return undefined;
    return Object.entries(columns).find(
      ([, name]) => name.toLowerCase() === column,
    )?.[0];
  };
  const cards: CardSteps = {};
  for (const state of ["queued", "working", "review", "testing"] as const) {
    const id = stepOf(state);
    if (id) cards[state] = id;
  }
  // A stuck card is the working step, failed.
  const stuck = stepOf("stuck") ?? cards.working;
  if (stuck) cards.stuck = stuck;
  // No map to pin: callers fall back to the built-in one.
  return Object.keys(cards).length ? cards : undefined;
};

/** A board state, if the pinned step-to-column map shows it. */
export const cardState = (
  policy: Pick<DeliveryPolicy, "cards"> | undefined,
  state: BoardState,
): BoardState | undefined =>
  (policy?.cards ?? DEFAULT_CARDS)[state as keyof CardSteps]
    ? state
    : undefined;

/**
 * Where a PR's card goes in this phase, from the pinned step-to-column map:
 * Review once the PR is out of draft (checks that run only on some changes
 * may never report, so waiting on them would leave the card in Working for
 * good), Stuck when checks failed, else Working. Undefined where the
 * workflow maps no column for it.
 */
export const cardFor = (
  policy: Pick<DeliveryPolicy, "cards"> | undefined,
  phase: CardPhase,
): BoardState | undefined => {
  const cards = policy?.cards ?? DEFAULT_CARDS;
  switch (phase) {
    case "validated":
    case "unvalidated":
    case "ready_checks":
      return cards.review ? "review" : undefined;
    case "failed":
      return cards.stuck ? "stuck" : undefined;
    default:
      return cards.working ? "working" : undefined;
  }
};

/** Where a merged task's card goes: Testing, when the workflow maps a step to it. */
export const testingCard = (
  policy: Pick<DeliveryPolicy, "cards"> | undefined,
): BoardState | undefined =>
  (policy?.cards ?? DEFAULT_CARDS).testing ? "testing" : undefined;

const stepVariableCall = (
  variables: ResolvedWorkflow["steps"][number]["variables"],
): string | undefined => {
  const normalized = normalizeGflVars(variables);
  const candidate = normalized["kado-step"] ?? normalized.action;

  return typeof candidate === "string" ? candidate : undefined;
};

const hasExplicitBinding = (step: ResolvedWorkflow["steps"][number]): boolean =>
  Boolean(step.action?.calls) ||
  Boolean(step.actions?.some((a) => a.calls)) ||
  stepVariableCall(step.variables) !== undefined;

const stepBinding = (
  step: ResolvedWorkflow["steps"][number],
): string | undefined => {
  const raw = readPrimaryStepAction(step) ?? stepVariableCall(step.variables);

  return raw !== undefined
    ? gflKeyword(unquoteGflLiteral(raw)).toLowerCase()
    : undefined;
};

/** The step that brings a branch up to date with its base. */
const updateBaseStep = (workflow: Pick<ResolvedWorkflow, "steps">) =>
  workflow.steps.find(
    (s) => s.kind === "task" && stepBinding(s) === "kado:update-base",
  ) ??
  workflow.steps.find(
    (s) =>
      s.kind === "task" && !hasExplicitBinding(s) && /\bbase\b/i.test(s.title),
  );

/** The decision where the Reviewer passes or blocks a Jr Engineer's PR. */
const juniorGateStep = (workflow: Pick<ResolvedWorkflow, "steps">) =>
  workflow.steps.find(
    (s) =>
      s.kind === "decision" &&
      s.role === "reviewer" &&
      stepBinding(s) === "kado:junior-review",
  ) ??
  workflow.steps.find(
    (s) =>
      s.kind === "decision" &&
      s.role === "reviewer" &&
      !hasExplicitBinding(s) &&
      /\bjr\b|junior/i.test(s.title),
  );

/** Workflow version and derived policy pinned on a task at creation time. */
export const PinnedDeliveryWorkflow = z.object({
  name: z.string(),
  version: z.string(),
  policy: DeliveryPolicy,
});
export type PinnedDeliveryWorkflow = z.infer<typeof PinnedDeliveryWorkflow>;

const rawVar = (
  workflow: Pick<ResolvedWorkflow, "variables">,
  name: string,
): JsonValue | undefined => {
  const want = gflName(name).toLowerCase();

  for (const [k, v] of Object.entries(normalizeGflVars(workflow.variables))) {
    if (k.toLowerCase() === want) return v;
  }

  return undefined;
};

const boolVar = (
  workflow: Pick<ResolvedWorkflow, "variables">,
  name: string,
  fallback: boolean,
): boolean => {
  const parsed = GflBoolean.safeParse(rawVar(workflow, name));

  return parsed.success ? parsed.data : fallback;
};

const intVar = (
  workflow: Pick<ResolvedWorkflow, "variables">,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number => {
  const v = rawVar(workflow, name);
  const s =
    typeof v === "string" ? gflKeyword(unquoteGflLiteral(v)) : undefined;
  const n = typeof v === "number" ? v : s ? Number(s) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
};

/**
 * Derive the live delivery lifecycle policy from a resolved GFL workflow
 * (either the built-in default or an organization's edited version).
 */
export const deliveryPolicy = (
  workflow: ResolvedWorkflow,
  cards?: CardSteps,
): DeliveryPolicy => {
  const hasLeadLane = workflow.lanes.some((l) => l.role === "lead");
  const leadReview = workflow.steps.some(
    (s) => s.role === "lead" && (s.kind === "decision" || s.kind === "task"),
  );
  const leadMaxRounds = leadReview
    ? intVar(workflow, "lead-max-rounds", DEFAULT_LEAD_MAX_ROUNDS, 0, 10)
    : 0;
  const leadHandlesStops =
    hasLeadLane && boolVar(workflow, "lead-handles-stops", true);
  const pmGrooms =
    workflow.lanes.some((l) => l.role === "pm") &&
    boolVar(workflow, "pm-grooms", true);
  const qaOnTesting = workflow.steps.some(
    (s) => s.role === "qa" || s.role === "acceptance-owner",
  );
  const signOffHolders = roleHolders(workflow, "reviewer");
  const mode = rawVar(workflow, "base-updates");
  const named =
    typeof mode === "string"
      ? gflKeyword(unquoteGflLiteral(mode)).toLowerCase()
      : "";
  const baseUpdates: BaseUpdates = updateBaseStep(workflow)
    ? (BASE_UPDATES as readonly string[]).includes(named)
      ? (named as BaseUpdates)
      : "failure"
    : "never";
  const holdUnverified = boolVar(workflow, "hold-unverified", true);
  const waitReadyChecks = boolVar(workflow, "wait-ready-checks", true);
  const skip = rawVar(workflow, "lead-budget-skip");
  const leadBudgetSkip: LeadBudgetSkip =
    typeof skip === "string" &&
    gflKeyword(unquoteGflLiteral(skip)).toLowerCase() === "hold"
      ? "hold"
      : "ask";
  const juniorGate = Boolean(juniorGateStep(workflow));
  return {
    leadReview,
    leadMaxRounds,
    leadHandlesStops,
    pmGrooms,
    qaOnTesting,
    signOffHolders,
    baseUpdates,
    holdUnverified,
    waitReadyChecks,
    leadBudgetSkip,
    juniorGate,
    ...(cards ? { cards } : {}),
  };
};

/** The flags outside the board that shape software delivery. */
export interface DeliveryFlags {
  /** When Kado brings a pull request up to date with its base. */
  readonly baseUpdates?: "failure" | "behind" | "never";
}

/** A step by name; ids are numbered in order once the list is known. */
interface Draft {
  readonly key: string;
  readonly title: string;
  readonly type: GflNode["type"];
  readonly swimlane: string;
  readonly labels?: Partial<Record<GflPort, string>>;
  readonly next: ReadonlyArray<[GflPort | undefined, string]>;
}

const draft = (
  key: string,
  title: string,
  type: Draft["type"],
  swimlane: string,
  ...next: Array<[GflPort | undefined, string]>
): Draft => ({ key, title, type, swimlane, next });

const labeledDraft = (
  key: string,
  title: string,
  type: Draft["type"],
  swimlane: string,
  labels: Partial<Record<GflPort, string>>,
  ...next: Array<[GflPort | undefined, string]>
): Draft => ({ key, title, type, swimlane, labels, next });

/**
 * Today's board and repository flags written as a GFL workflow object: the
 * ready columns, plan rules, Lead review, Testing QA and base updates. An
 * organization can register an edited version of `software-delivery` in its
 * workflow registry; new runs pin that version's derived policy.
 */
export const softwareDelivery = (
  board?: Pick<BoardSettings, "columns" | "ready" | "plans">,
  flags: DeliveryFlags = {},
): { definition: WorkflowDefinition; columns: Record<string, string> } => {
  const plans = Boolean(board?.plans);
  const testing = Boolean(board?.columns?.testing);
  const rebase =
    flags.baseUpdates !== undefined && flags.baseUpdates !== "never";
  const baseUpdates = flags.baseUpdates;
  const afterReview = testing ? "test" : "done";
  const drafts: Draft[] = [
    draft(
      "ready",
      board?.ready?.length
        ? `Card is in ${board.ready.join(" or ")}`
        : "Card is assigned to Kado",
      "wait",
      "PM",
      [undefined, plans ? "plan-check" : "implement"],
    ),
    ...(plans
      ? [
          draft(
            "plan-check",
            "Does this card require plan approval?",
            "decision",
            "Lead",
            ["yes", "plan"],
            ["no", "implement"],
          ),
          draft("plan", "Prepare or revise the plan", "task", "Engineer", [
            undefined,
            "plan-approval",
          ]),
          draft(
            "plan-approval",
            "Approve the plan?",
            "decision",
            "Reviewer",
            ["yes", "implement"],
            ["no", "plan"],
          ),
        ]
      : []),
    draft(
      "implement",
      "Implement the card and open or update its pull request",
      "task",
      "Engineer",
      [undefined, rebase ? "update-base" : "junior-review"],
    ),
    ...(rebase
      ? [
          draft(
            "update-base",
            flags.baseUpdates === "behind"
              ? "Bring the branch up to date with its base"
              : "Update the branch from its base when checks fail",
            "task",
            "Engineer",
            [undefined, "junior-review"],
          ),
        ]
      : []),
    labeledDraft(
      "lead-review",
      "Lead reviews the pull request before asking a person",
      "decision",
      "Lead",
      { yes: "ready", no: "findings", maybe: "escalate" },
      ["yes", "review"],
      ["no", "implement"],
      ["maybe", "review"],
    ),
    draft(
      "review",
      "Approve this revision?",
      "decision",
      "Reviewer",
      ["yes", "merge"],
      ["no", "implement"],
    ),
    draft("merge", "Await authorized merge", "wait", "Delivery System", [
      undefined,
      afterReview,
    ]),
    ...(testing
      ? [
          draft(
            "test",
            "Test the merged change in Testing",
            "decision",
            "Acceptance Owner",
            ["yes", "done"],
            ["no", "implement"],
          ),
        ]
      : []),
    draft("done", "Card closed", "milestone", "PM"),
    // A Jr Engineer's PR waits on the Reviewer before the Lead reads it; a
    // blocking review hands it to a Sr Engineer. Other PRs pass straight on.
    draft(
      "junior-review",
      "Did the Reviewer pass the Jr Engineer's pull request?",
      "decision",
      "Reviewer",
      ["yes", "lead-review"],
      ["no", "takeover"],
    ),
    draft(
      "takeover",
      "Sr Engineer takes over the pull request",
      "task",
      "Engineer",
      [undefined, "lead-review"],
    ),
  ];
  const ids = new Map(drafts.map((d, i) => [d.key, String(i + 1)]));
  const swimlanes = [...new Set(drafts.map((d) => d.swimlane))];
  const model: GflNode[] = drafts.map((d) => ({
    id: ids.get(d.key)!,
    type: d.type,
    title: d.title,
    swimlane: swimlaneKey(d.swimlane),
    ...(d.labels?.yes ? { "yes-label": d.labels.yes } : {}),
    ...(d.labels?.no ? { "no-label": d.labels.no } : {}),
    ...(d.labels?.maybe ? { "maybe-label": d.labels.maybe } : {}),
    ...(d.next.length
      ? {
          edges: d.next.map(([label, to]) => ({
            target: ids.get(to)!,
            ...(label ? { label } : {}),
          })),
        }
      : {}),
  }));
  const columns: Record<string, string> = {};
  const c = board?.columns ?? {};
  if (c.queued) columns[c.queued] = ids.get("ready")!;
  if (c.working) columns[c.working] = ids.get("implement")!;
  if (c.review) columns[c.review] = ids.get("review")!;
  if (c.testing) columns[c.testing] = ids.get("test")!;
  return {
    definition: {
      name: SOFTWARE_DELIVERY,
      title: "Software delivery",
      versions: [
        {
          version: "1",
          workflow: {
            type: "blueprint",
            key: SOFTWARE_DELIVERY,
            title: "Software delivery",
            swimlanes: swimlanes.map((name) => ({ name })),
            outputs: { ".code": ":change" },
            variables: {
              ".engine": ":kado",
              ".lead-max-rounds": DEFAULT_LEAD_MAX_ROUNDS,
              ".lead-handles-stops": true,
              ".pm-grooms": true,
              ...(rebase ? { ".base-updates": baseUpdates } : {}),
              ".hold-unverified": true,
              ".wait-ready-checks": true,
              ".lead-budget-skip": "ask",
            },
            model,
          },
        },
      ],
    },
    columns,
  };
};

/** Why a workflow can't be used for a card, or what it resolved to. */
export type Resolution =
  | {
      readonly workflow: ResolvedWorkflow;
      /** The step the card starts at: its column's, else the workflow's. */
      readonly step: string;
      /** Step id to column, to show where a run is on the board. */
      readonly columns: Record<string, string>;
      /** Lower-cased column to step id, for a card entering a column. */
      readonly byColumn: Record<string, string>;
    }
  | { readonly refused: string };

/**
 * The workflow a card runs, pinned: the one its labels pick, else the one its
 * board names, else the built-in software delivery workflow. A board's column
 * map says which step a card starts at and which column shows each step.
 */
export const resolveWorkflow = (input: {
  org?: OrgWorkflows;
  labels?: ReadonlyArray<string>;
  board?: BoardSettings;
  flags?: DeliveryFlags;
  column?: string;
}): Resolution => {
  const named = input.board?.workflow;
  const picked = workflowPick(input.labels ?? []);
  const name = picked ?? named?.name;
  const builtIn = softwareDelivery(input.board, input.flags);
  const wanted = name ?? SOFTWARE_DELIVERY;
  const def =
    input.org?.workflows.find(
      (w) => w.name.toLowerCase() === wanted.toLowerCase(),
    ) ??
    (wanted.toLowerCase() === SOFTWARE_DELIVERY
      ? builtIn.definition
      : undefined);
  if (!def) {
    return {
      refused: `no workflow "${wanted}" in the organization's registry`,
    };
  }
  const own =
    named && named.name.toLowerCase() === def.name.toLowerCase()
      ? named
      : undefined;
  const workflow = resolveVersion(def, own?.version);
  if (!workflow) {
    return {
      refused: `workflow "${def.name}" has no version "${own?.version}"`,
    };
  }
  // The board's own map, else (for the built-in) the one its settings imply.
  const map: Record<string, string> =
    own?.columns ??
    (def === builtIn.definition
      ? builtIn.columns
      : ({} as Record<string, string>));
  const byColumn: Record<string, string> = {};
  const columns: Record<string, string> = {};
  for (const [column, id] of Object.entries(map)) {
    if (!workflow.steps.some((s) => s.id === id)) {
      return {
        refused: `column "${column}" is mapped to "${id}", which isn't a step of ${workflow.name}@${workflow.version}`,
      };
    }
    byColumn[column.toLowerCase()] = id;
    columns[id] ??= column;
  }
  // A card enters at its column's step, unless that ends the workflow.
  const entered = input.column
    ? byColumn[input.column.toLowerCase()]
    : undefined;
  const start =
    entered &&
    workflow.steps.find((s) => s.id === entered)?.kind !== "milestone"
      ? entered
      : workflow.start;
  return { workflow, step: start, columns, byColumn };
};
