import type { Coordinator } from "../coordinator";
import type { GitHubApp } from "./app";
import { blockCard } from "./blocked";
import type { GitHubBoards } from "./boards";
import { publishContextOf } from "./publisher";

/** The most cards one sweep moves. */
const MAX_MOVES = 25;
/** A worker is still on the card in these states. */
const WORKING = new Set([
  "queued",
  "claimed",
  "running",
  "reconciliation_required",
]);

/** What one sweep of the working column did. */
export interface DrinkingSweepResult {
  readonly blocked: number;
  readonly testing: number;
}

/**
 * The scheduled backstop for a missed webhook: cards left in a board's
 * working column with no running or queued worker. One paused on a person
 * (or whose run gave up) is blocked; one that finished with no changes goes
 * to the testing column. Column names come from each board's settings.
 */
export class DrinkingSweep {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly boards: GitHubBoards,
    private readonly app: GitHubApp,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  public async run(): Promise<DrinkingSweepResult> {
    const boards = new Map(
      (await this.coordinator.listBoards()).map((b) => [b.board, b]),
    );
    const inWorking = new Map<string, string>();
    for (const item of await this.coordinator.listBoardItems()) {
      const working = boards.get(item.board)?.settings.columns.working;
      if (working && item.column === working) {
        inWorking.set(item.contentId, item.board);
      }
    }
    if (inWorking.size === 0) return { blocked: 0, testing: 0 };

    let blocked = 0;
    let testing = 0;
    for (const task of await this.coordinator.listTasks()) {
      if (blocked + testing >= MAX_MOVES) break;
      const assignmentId = task.assignmentIds.at(-1);
      if (!assignmentId) continue;
      const assignment = await this.coordinator.getAssignment(assignmentId);
      const c = assignment?.source.context ?? {};
      const contentId = c.issueNodeId ? String(c.issueNodeId) : undefined;
      if (!assignment || !contentId || !inWorking.has(contentId)) continue;
      // A PR's follow-up, or a PR's own card, isn't a card waiting on a person.
      if (c.followUp || c.pullNumber) continue;
      if (!c.installationId || !c.owner || !c.repo || !c.issueNumber) continue;
      if (WORKING.has(assignment.state)) continue;
      const context = publishContextOf(assignment.source);
      try {
        if (
          task.waiting ||
          assignment.state === "waiting_for_input" ||
          assignment.state === "failed"
        ) {
          await blockCard(
            {
              app: this.app,
              boards: this.boards,
              coordinator: this.coordinator,
            },
            { ...context, issueNodeId: contentId },
            task.taskId,
          );
          blocked++;
        } else if (
          assignment.state === "succeeded" &&
          !task.pullRequestNumber &&
          !task.pushedSha &&
          !task.workspacePullRequests?.length
        ) {
          await this.boards.move(contentId, "testing", {
            owner: context.owner,
          });
          testing++;
        }
      } catch (error) {
        this.log({
          msg: "kado.drinking_sweep_failed",
          taskId: task.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.log({ msg: "kado.drinking_sweep", blocked, testing });
    return { blocked, testing };
  }
}
