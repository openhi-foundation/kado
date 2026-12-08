import type { BoardSettings } from "./boards";
import {
  gflName,
  laneKey,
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

/**
 * Runtime lifecycle policy derived from a resolved `software-delivery` GFL
 * workflow. Pinned on a task when work starts so editing the org's workflow
 * changes new runs without altering cards already in flight.
 */
export interface DeliveryPolicy {
  /** Whether the Lead reviews PRs before asking a person. */
  readonly leadReview: boolean;
  /** Maximum rounds of Lead findings before escalating to a person (0 = always escalate). */
  readonly leadMaxRounds: number;
  /** Whether the Lead tries to answer worker questions/stops before escalating. */
  readonly leadHandlesStops: boolean;
  /** Whether the PM lane is active for grooming / check-ins. */
  readonly pmGrooms: boolean;
  /** Whether entering Testing runs automated QA. */
  readonly qaOnTesting: boolean;
  /** People configured to sign off on PRs (holders of the `reviewer` lane). */
  readonly signOffHolders: ReadonlyArray<string>;
}

/** Workflow version and derived policy pinned on a task at creation time. */
export interface PinnedDeliveryWorkflow {
  readonly name: string;
  readonly version: string;
  readonly policy: DeliveryPolicy;
}

const rawVar = (
  workflow: Pick<ResolvedWorkflow, "variables">,
  name: string,
): unknown => {
  const want = gflName(name).toLowerCase();
  for (const [k, v] of Object.entries(workflow.variables ?? {})) {
    if (gflName(k).toLowerCase() === want) return v;
  }
  return undefined;
};

const boolVar = (
  workflow: Pick<ResolvedWorkflow, "variables">,
  name: string,
  fallback: boolean,
): boolean => {
  const v = rawVar(workflow, name);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = gflName(v).toLowerCase();
    if (s === "true") return true;
    if (s === "false") return false;
  }
  return fallback;
};

const intVar = (
  workflow: Pick<ResolvedWorkflow, "variables">,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number => {
  const v = rawVar(workflow, name);
  const s = typeof v === "string" ? gflName(v).trim() : undefined;
  const n = typeof v === "number" ? v : s ? Number(s) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
};

/**
 * Derive the live delivery lifecycle policy from a resolved GFL workflow
 * (either the built-in default or an organization's edited version).
 */
export const deliveryPolicy = (workflow: ResolvedWorkflow): DeliveryPolicy => {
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
  return {
    leadReview,
    leadMaxRounds,
    leadHandlesStops,
    pmGrooms,
    qaOnTesting,
    signOffHolders,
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
  readonly lane: string;
  readonly labels?: Partial<Record<GflPort, string>>;
  readonly next: ReadonlyArray<[GflPort | undefined, string]>;
}

const draft = (
  key: string,
  title: string,
  type: Draft["type"],
  lane: string,
  ...next: Array<[GflPort | undefined, string]>
): Draft => ({ key, title, type, lane, next });

const labeledDraft = (
  key: string,
  title: string,
  type: Draft["type"],
  lane: string,
  labels: Partial<Record<GflPort, string>>,
  ...next: Array<[GflPort | undefined, string]>
): Draft => ({ key, title, type, lane, labels, next });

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
      [undefined, rebase ? "update-base" : "lead-review"],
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
            [undefined, "lead-review"],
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
  ];
  const ids = new Map(drafts.map((d, i) => [d.key, String(i + 1)]));
  const lanes = [...new Set(drafts.map((d) => d.lane))];
  const model: GflNode[] = drafts.map((d) => ({
    id: ids.get(d.key)!,
    type: d.type,
    title: d.title,
    lane: laneKey(d.lane),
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
            swimlanes: lanes.map((name) => ({ name })),
            outputs: { ".code": ":change" },
            variables: {
              ".engine": ":kado",
              ".lead-max-rounds": DEFAULT_LEAD_MAX_ROUNDS,
              ".lead-handles-stops": true,
              ".pm-grooms": true,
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
