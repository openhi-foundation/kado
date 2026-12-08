import {
  WORKFLOW_CONTRACT_VERSION,
  type ProviderCapabilities,
  type ProviderResumeRequest,
  type RunReport,
  type ProviderStartRequest,
  type WorkflowInputs,
  type WorkflowProvider,
  type WorkflowStep,
} from "@kado/protocol";

/** A workflow the reference provider runs. */
export interface ReferenceWorkflow {
  readonly id: string;
  readonly version: string;
  /** What it returns: an artifact of this kind, or a code change. */
  readonly result:
    | { readonly kind: "artifact"; readonly artifact: string }
    | { readonly kind: "code" };
  /**
   * The diagram it walks. It runs through tasks and waits, stops at a
   * decision for a person's outcome, and succeeds at a milestone. Without
   * steps it succeeds at once.
   */
  readonly steps?: ReadonlyArray<WorkflowStep>;
  /** The artifact's content, from the inputs and the round (1, 2, ...). */
  readonly render?: (inputs: WorkflowInputs, round: number) => string;
}

interface Run {
  readonly workflow: ReferenceWorkflow;
  readonly inputs: WorkflowInputs;
  readonly card: string;
  round: number;
  sequence: number;
  status: RunReport["status"];
  step?: string;
}

/**
 * A minimal provider, in memory, that follows the contract: `start` and
 * `resume` repeat safely on their key, a finished run can't be canceled,
 * and every report counts its sequence up. Copy it as a starting point; it
 * is what Kado's own tests run against.
 */
export class ReferenceProvider implements WorkflowProvider {
  /** How many runs were really started, for tests to check retries. */
  public starts = 0;
  private readonly runs = new Map<string, Run>();
  private readonly byStartKey = new Map<string, string>();
  private readonly resumed = new Map<string, RunReport>();

  public constructor(
    private readonly workflows: ReadonlyArray<ReferenceWorkflow>,
    private readonly name = "reference",
  ) {}

  public async capabilities(): Promise<ProviderCapabilities> {
    return {
      contract: WORKFLOW_CONTRACT_VERSION,
      provider: this.name,
      operations: ["start", "inspect", "resume", "cancel"],
      workflows: this.workflows.map((w) => ({
        id: w.id,
        versions: [w.version],
        results: [w.result.kind],
        artifacts: w.result.kind === "artifact" ? [w.result.artifact] : [],
        resumable: Boolean(w.steps?.some((x) => x.kind === "decision")),
      })),
    };
  }

  public async start(request: ProviderStartRequest): Promise<RunReport> {
    const seen = this.byStartKey.get(request.idempotencyKey);
    if (seen) return this.inspect(seen);
    const workflow = this.workflows.find(
      (w) => w.id === request.workflow && w.version === request.version,
    );
    if (!workflow) {
      throw new Error(
        `unknown workflow ${request.workflow}@${request.version}`,
      );
    }
    this.starts += 1;
    const runId = `run-${this.starts}`;
    const run: Run = {
      workflow,
      inputs: request.inputs,
      card: request.card,
      round: 1,
      sequence: 0,
      status: "running",
      step: request.step ?? workflow.steps?.[0]?.id,
    };
    this.advance(run);
    this.runs.set(runId, run);
    this.byStartKey.set(request.idempotencyKey, runId);
    return this.inspect(runId);
  }

  public async inspect(runId: string): Promise<RunReport> {
    const run = this.must(runId);
    const { workflow } = run;
    const report: RunReport = {
      runId,
      status: run.status,
      version: workflow.version,
      sequence: run.sequence,
      ...(run.step ? { step: run.step } : {}),
      artifacts: [],
      evidence: [{ id: "provider", summary: `ran by ${this.name}` }],
      message: undefined,
    };
    if (workflow.result.kind === "artifact") {
      report.artifacts = [
        {
          id: "main",
          kind: workflow.result.artifact,
          title: workflow.result.artifact,
          format: "markdown",
          content: (
            workflow.render ??
            ((i, r) =>
              `# ${workflow.result.kind}\n\nDraft ${r}\n\n${JSON.stringify(i)}`)
          )(run.inputs, run.round),
        },
      ];
    } else if (run.status === "succeeded") {
      report.change = { branch: `workflow/${runId}`, commit: "abcdef1234567" };
    }
    return report;
  }

  public async resume(request: ProviderResumeRequest): Promise<RunReport> {
    const done = this.resumed.get(request.idempotencyKey);
    if (done) return done;
    const run = this.must(request.runId);
    const here = run.workflow.steps?.find((x) => x.id === run.step);
    if (run.status === "waiting_for_approval" && here) {
      const edge = here.next.find(
        (e) => e.label?.toLowerCase() === request.outcome.toLowerCase(),
      );
      if (!edge) {
        throw new Error(`"${request.outcome}" isn't an outcome of ${here.id}`);
      }
      run.sequence += 1;
      run.round += 1;
      run.step = edge.to;
      run.status = "running";
      this.advance(run);
    }
    const report = await this.inspect(request.runId);
    this.resumed.set(request.idempotencyKey, report);
    return report;
  }

  public async cancel(runId: string): Promise<RunReport> {
    const run = this.must(runId);
    if (run.status === "running" || run.status === "waiting_for_approval") {
      run.sequence += 1;
      run.status = "canceled";
    }
    return this.inspect(runId);
  }

  /** Walk the diagram until a decision, the end, or a step with no way on. */
  private advance(run: Run) {
    const steps = run.workflow.steps;
    if (!steps) {
      run.status = "succeeded";
      return;
    }
    for (let i = 0; i < 100; i++) {
      const step = steps.find((x) => x.id === run.step);
      if (!step) break;
      if (step.kind === "decision") {
        run.status = "waiting_for_approval";
        return;
      }
      if (step.next.length === 0) {
        run.status = "succeeded";
        return;
      }
      run.step = step.next[0].to;
    }
    run.status = "failed";
  }

  private must(runId: string): Run {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`no run ${runId}`);
    return run;
  }
}
