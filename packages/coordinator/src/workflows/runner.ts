import {
  applyReport,
  runEvent,
  withEvents,
  bindingProblem,
  hasDecision,
  outcomesOf,
  pendingDecision,
  stepOf,
  effectKey,
  effectsFor,
  isRunFinal,
  resultProblem,
  runKey,
  type ResolvedWorkflow,
  type ProviderCapabilities,
  type RunEffect,
  type RunReport,
  type WorkflowProvider,
  type WorkflowRunRecord,
} from "@kado/protocol";

/** Where run records are kept. A restart reads the same records back. */
export interface WorkflowRunStore {
  get(key: string): Promise<WorkflowRunRecord | undefined>;
  /** Store a new record; false when one with the key already exists. */
  create(record: WorkflowRunRecord): Promise<boolean>;
  /** Replace a record. */
  put(record: WorkflowRunRecord): Promise<void>;
  /** Every run a card has had. */
  list(card: string): Promise<Array<WorkflowRunRecord>>;
  /** Runs still going or with effects left to do, for a restart to pick up. */
  open(): Promise<Array<WorkflowRunRecord>>;
}

/** Whether a run is over and everything Kado owed for it is done. */
export const runSettled = (record: WorkflowRunRecord): boolean =>
  isRunFinal(record.status) &&
  (resultProblem(record)
    ? record.effects.includes(effectKey("report_ending", record))
    : effectsFor(record).every((e) =>
        record.effects.includes(effectKey(e, record)),
      ));

/** A run's position among its card's runs: the `|run|N` suffix, 0 if none. */
const runOrdinal = (key: string): number => {
  const at = key.lastIndexOf("|run|");
  return at < 0 ? 0 : Number(key.slice(at + 5)) || 0;
};

/** Runs oldest first. Keys don't sort that way as text (run 10 before 2). */
export const inRunOrder = (
  records: Array<WorkflowRunRecord>,
): Array<WorkflowRunRecord> =>
  records.sort(
    (a, b) =>
      a.key
        .replace(/\|run\|\d+$/, "")
        .localeCompare(b.key.replace(/\|run\|\d+$/, "")) ||
      runOrdinal(a.key) - runOrdinal(b.key),
  );

export class MemoryWorkflowRunStore implements WorkflowRunStore {
  private readonly records = new Map<string, WorkflowRunRecord>();
  public async get(key: string) {
    return this.records.get(key);
  }
  public async create(record: WorkflowRunRecord) {
    if (this.records.has(record.key)) return false;
    this.records.set(record.key, record);
    return true;
  }
  public async put(record: WorkflowRunRecord) {
    this.records.set(record.key, record);
  }
  public async list(card: string) {
    return inRunOrder(
      [...this.records.values()].filter((r) => r.card === card),
    );
  }
  public async open() {
    return [...this.records.values()].filter((r) => !runSettled(r));
  }
}

/**
 * What Kado does in the world for a run. Each call carries a key that is the
 * same on every retry: a sink must do it once per key (a comment carrying the
 * key, say, or a lookup first). The runner records the key when the call
 * returns, so a crash in between repeats the call, never the effect.
 */
export interface RunEffects {
  requestReview(record: WorkflowRunRecord, key: string): Promise<void>;
  publishArtifact(record: WorkflowRunRecord, key: string): Promise<void>;
  /** Only ever called for a run expecting code. */
  openPullRequest(record: WorkflowRunRecord, key: string): Promise<void>;
  reportEnding(
    record: WorkflowRunRecord,
    key: string,
    problem?: string,
  ): Promise<void>;
  /** Show the step the run is at: say it, and move the card to its column. */
  projectStep(record: WorkflowRunRecord, key: string): Promise<void>;
}

export type StartResult =
  | { readonly started: false; readonly coding: true }
  | { readonly started: false; readonly refused: string }
  | { readonly started: true; readonly record: WorkflowRunRecord };

/**
 * Runs the workflows cards resolve to through providers. A workflow on
 * Kado's own engine (the built-in software delivery) is untouched: `start`
 * says so and the existing task lifecycle handles the card.
 */
export class WorkflowRunner {
  private readonly caps = new Map<string, ProviderCapabilities>();

  public constructor(
    private readonly providers: Readonly<Record<string, WorkflowProvider>>,
    private readonly store: WorkflowRunStore,
    private readonly effects: RunEffects,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** Start a card's resolved workflow at a step, once. */
  public async start(input: {
    card: string;
    workflow: ResolvedWorkflow;
    step: string;
    /** Step id to the column that shows it. */
    columns?: Record<string, string>;
    board?: string;
    surface?: Readonly<Record<string, string | number>>;
  }): Promise<StartResult> {
    const { workflow } = input;
    if (workflow.engine.kind !== "provider") {
      return { started: false, coding: true };
    }
    const engine = workflow.engine;
    const base = runKey(input.card, workflow.name, input.step);

    // Already started and not over: the version it pinned stands, whatever
    // the registry says now. A run that finished and settled doesn't block a
    // new one; it gets its own key.
    const runs = (await this.store.list(input.card)).filter(
      (r) => r.key === base || r.key.startsWith(`${base}|run|`),
    );
    const open = runs.find((r) => !runSettled(r));
    if (open) return { started: true, record: await this.sync(open.key) };
    // A run that succeeded is the card's result: assigning it again, or a
    // duplicate event, must not run the workflow (and open a PR) twice. Only
    // a failed or canceled run gives way to a new one.
    const done = runs.filter((r) => r.status === "succeeded").pop();
    if (done) return { started: true, record: done };
    const key = runs.length ? `${base}|run|${runs.length}` : base;

    const provider = this.providers[engine.provider];
    if (!provider) {
      return { started: false, refused: `no provider "${engine.provider}"` };
    }
    const caps = await this.capabilities(engine.provider);
    const problem = bindingProblem(workflow, caps, {
      approval: hasDecision(workflow),
    });
    if (problem) return { started: false, refused: problem };

    const report = await provider.start({
      idempotencyKey: key,
      workflow: engine.workflow ?? workflow.name,
      version: workflow.version,
      inputs: engine.inputs,
      role: stepOf(workflow, input.step)?.role,
      step: input.step,
      expected: workflow.expected,
      card: input.card,
    });
    await this.store.create({
      key,
      card: input.card,
      workflow,
      inputs: engine.inputs,
      startStep: input.step,
      columns: input.columns ?? {},
      ...(input.board ? { board: input.board } : {}),
      ...(input.surface ? { surface: input.surface } : {}),
      externalRunId: report.runId,
      version: report.version,
      status: "running",
      sequence: -1,
      artifacts: [],
      evidence: [],
      events: [],
      effects: [],
      resumes: 0,
    });
    return { started: true, record: await this.report(key, report) };
  }

  /** Ask the provider where a run stands, and act on it. */
  public async sync(key: string): Promise<WorkflowRunRecord> {
    const record = await this.must(key);
    if (runSettled(record)) return record;
    const report = await this.provider(record).inspect(record.externalRunId);
    return this.report(key, report);
  }

  /**
   * A report a provider pushed. Duplicates and late ones change nothing and
   * repeat nothing.
   */
  public async report(
    key: string,
    report: RunReport,
  ): Promise<WorkflowRunRecord> {
    const record = await this.must(key);
    const next = applyReport(record, report, this.now());
    if (next.changed) await this.store.put(next.record);
    return this.settle(next.record);
  }

  /**
   * A person's decision on a run waiting at a decision step. The outcome must
   * be one of that step's edge labels. It resumes the run with a key from its
   * resume count, so a repeat, or a retry after a crash between the provider
   * and the store, resumes it once. A decision on anything else changes
   * nothing.
   */
  public async decide(
    key: string,
    outcome: string,
    feedback?: string,
    /** Who decided: a login on a GitHub board. */
    actor = "unknown",
  ): Promise<WorkflowRunRecord> {
    let record = await this.must(key);
    const step = pendingDecision(record);
    if (!step) return this.settle(record);
    const edge = step.next.find(
      (e) => e.label?.toLowerCase() === outcome.toLowerCase(),
    );
    if (!edge?.label) {
      throw new Error(
        `"${outcome}" isn't an outcome of "${step.id}" (${outcomesOf(record.workflow, step.id).join(", ")})`,
      );
    }
    // The count moves in the same write as the provider's report, so a retry
    // after any earlier failure resumes with the same key.
    const report = await this.provider(record).resume({
      runId: record.externalRunId,
      idempotencyKey: `${record.key}|resume|${record.resumes + 1}`,
      outcome: edge.label,
      feedback,
    });
    const at = this.now();
    // The decision comes before the step it ends completes.
    const decided = withEvents(record, [
      runEvent(record, "decision.made", `${record.resumes + 1}`, at, {
        step: step.id,
        actor,
        outcome: edge.label,
      }),
    ]);
    const next = applyReport(decided, report, at);
    record = { ...next.record, resumes: record.resumes + 1 };
    await this.store.put(record);
    return this.settle(record);
  }

  /** Cancel a run that's still going; a finished run stays as it is. */
  public async cancel(key: string): Promise<WorkflowRunRecord> {
    const record = await this.must(key);
    if (isRunFinal(record.status)) return record;
    const report = await this.provider(record).cancel(record.externalRunId);
    return this.report(key, report);
  }

  private async settle(record: WorkflowRunRecord): Promise<WorkflowRunRecord> {
    const problem = resultProblem(record);
    const wanted: RunEffect[] = problem
      ? ["report_ending"]
      : effectsFor(record);
    let current = record;
    for (const effect of wanted) {
      const key = effectKey(effect, current);
      if (current.effects.includes(key)) continue;
      switch (effect) {
        case "project_step":
          await this.effects.projectStep(current, key);
          break;
        case "request_review":
          await this.effects.requestReview(current, key);
          break;
        case "publish_artifact":
          await this.effects.publishArtifact(current, key);
          break;
        case "open_pull_request":
          await this.effects.openPullRequest(current, key);
          break;
        case "report_ending":
          await this.effects.reportEnding(current, key, problem);
          break;
      }
      current = {
        ...current,
        effects: [...current.effects, key],
        ...(effect === "request_review"
          ? { reviewRequestedAt: this.now() }
          : {}),
      };
      await this.store.put(current);
    }
    return current;
  }

  private async capabilities(name: string) {
    let caps = this.caps.get(name);
    if (!caps) {
      caps = await this.providers[name].capabilities();
      this.caps.set(name, caps);
    }
    return caps;
  }

  private provider(record: WorkflowRunRecord): WorkflowProvider {
    const name =
      record.workflow.engine.kind === "provider"
        ? record.workflow.engine.provider
        : "";
    const p = this.providers[name];
    if (!p) throw new Error(`no provider "${name}"`);
    return p;
  }

  private async must(key: string): Promise<WorkflowRunRecord> {
    const record = await this.store.get(key);
    if (!record) throw new Error(`no workflow run ${key}`);
    return record;
  }
}
