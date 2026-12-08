import { planPending } from "@kado/protocol";
import type { Coordinator } from "../coordinator";
import type { GitHubLead } from "./lead";
import { publishContextOf } from "./publisher";
import type { GitHubPullRequests } from "./pulls";

/** The most PRs one sweep reads. */
const MAX_PULLS = 10;
/** The most waiting questions one sweep takes up. */
const MAX_QUESTIONS = 10;
/** A question gets this long to reach the Lead by its own event first. */
const QUESTION_AGE_MS = 30 * 60_000;

/** What one sweep did. */
export interface LeadSweepResult {
  /** PRs read again, or read for the first time. */
  readonly pulls: number;
  /** Waiting questions the Lead answered. */
  readonly answered: number;
  /** Organizations skipped because the Lead is at its share of the budget. */
  readonly skipped: ReadonlyArray<string>;
}

/**
 * The Lead's scheduled sweep of Kado's open PRs and runs waiting on an
 * answer: the same judgement as on an event, for what an event missed. An
 * organization the Lead has used its budget share in is left alone, and the
 * sweep says so.
 */
export class LeadSweep {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly pulls: GitHubPullRequests,
    private readonly lead: GitHubLead,
    private readonly now: () => number = () => Date.now(),
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  public async run(): Promise<LeadSweepResult> {
    const skipped = new Set<string>();
    // The Lead does less near its share: no sweeping at all.
    const allowed = async (owner: string) => {
      if (skipped.has(owner)) return false;
      const ready = await this.lead.lead.ready(owner, true);
      if ("skip" in ready) {
        skipped.add(owner);
        this.log({ msg: "kado.lead_sweep_skipped", owner, why: ready.skip });
        return false;
      }
      return true;
    };

    let pulls = 0;
    for (const record of await this.coordinator.listPullRequests()) {
      if (pulls >= MAX_PULLS) break;
      const owner = record.repository.split("/")[0];
      // Read once per head commit, and not again while its findings are out.
      if (record.lead && record.lead.sha === record.applied?.sha) continue;
      if (!record.installationId || !(await allowed(owner))) continue;
      const prTask = await this.coordinator.getTask?.(record.taskId);
      if (prTask?.workflow && !prTask.workflow.policy.leadReview) continue;
      try {
        await this.pulls.reconcile(record);
        pulls++;
      } catch (error) {
        this.log({
          msg: "kado.lead_sweep_pull_failed",
          repository: record.repository,
          number: record.number,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let answered = 0;
    let taken = 0;
    for (const task of await this.coordinator.listStalledTasks()) {
      if (taken >= MAX_QUESTIONS) break;
      // Waiting on other work to land, or already urgent: not a question.
      if (!task.waiting || task.waiting.on?.length || task.urgent) continue;
      if (task.workflow && !task.workflow.policy.leadHandlesStops) continue;
      const assignment = await this.coordinator.getAssignment(
        task.waiting.assignmentId,
      );
      if (!assignment || planPending(assignment)) continue;
      if (this.now() - Date.parse(assignment.updatedAt) < QUESTION_AGE_MS) {
        continue;
      }
      const c = assignment.source.context ?? {};
      if (!c.installationId || !c.owner || !c.repo) continue;
      const context = publishContextOf(assignment.source);
      if (!(await allowed(context.owner))) continue;
      // Once per question: a person was already asked, or the Lead tried.
      if (
        !(await this.coordinator.claimEvent(
          "lead-escalated",
          assignment.assignmentId,
        ))
      ) {
        continue;
      }
      taken++;
      let kept = false;
      try {
        const result = await this.lead.onStop({
          where: context,
          number: context.pullNumber ?? context.issueNumber,
          assignment,
          kind: "question",
          question: task.waiting.question,
          live: false,
          // Its work was kept when it stopped.
          save: async () => undefined,
        });
        if (result.outcome === "answered") answered++;
        kept =
          result.outcome === "answered" ||
          result.outcome === "escalate" ||
          result.outcome === "handled";
      } catch (error) {
        this.log({
          msg: "kado.lead_sweep_question_failed",
          taskId: task.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (!kept) {
          await this.coordinator.releaseEvent(
            "lead-escalated",
            assignment.assignmentId,
          );
        }
      }
    }
    this.log({
      msg: "kado.lead_sweep",
      pulls,
      answered,
      skipped: [...skipped],
    });
    return { pulls, answered, skipped: [...skipped] };
  }
}
