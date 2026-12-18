import type { Coordinator } from "../coordinator";
import type { GitHubApp } from "./app";
import { listed } from "./questions";

/** Where an issue or PR a task waits on stands. */
export type WaitState =
  /** Still open. */
  | "open"
  /** Merged, or closed as done. */
  | "landed"
  /** Closed without landing: not planned, a duplicate, or unmerged. */
  | "dropped"
  /** Kado can't read it. */
  | "unknown";

/**
 * Tasks waiting on other issues and PRs to land. A run that can't go on
 * until they do ends with `Waiting on:`; when they've all merged or closed
 * as done, Kado answers for itself and the task carries on, once its
 * working column has room. One that closes
 * without landing goes to a person instead. A person's reply in the
 * meantime answers it as usual, so they can always say "go ahead now".
 */
export class DependencyWaits {
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  /** An issue or PR closed: settle the tasks waiting on it. */
  public async onClosed(ref: string): Promise<number> {
    let settled = 0;
    const started = new Map<string, number>();
    for (const taskId of await this.coordinator.waitersOn(ref)) {
      if ((await this.settle(taskId, [ref], started)) !== "waiting") settled++;
    }
    return settled;
  }

  /**
   * The backstop, for closings whose events never came: settle every wait.
   * `landedOnly` looks only at waits that have all landed and need room,
   * which asks GitHub nothing, so it can run every minute.
   */
  public async sweep(opts: { landedOnly?: boolean } = {}): Promise<number> {
    const tasks = new Map<string, Array<string>>();
    for (const w of await this.coordinator.listWaitOns()) {
      tasks.set(w.taskId, [...(tasks.get(w.taskId) ?? []), w.ref]);
    }
    let settled = 0;
    const started = new Map<string, number>();
    for (const [taskId, refs] of tasks) {
      try {
        if (
          opts.landedOnly &&
          !(await this.coordinator.getTask(taskId))?.waiting?.landed
        ) {
          continue;
        }
        if ((await this.settle(taskId, refs, started)) !== "waiting") settled++;
      } catch (error) {
        this.log({
          msg: "kado.wait_settle_failed",
          taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return settled;
  }

  public async stateOf(ref: string): Promise<WaitState> {
    const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(ref);
    if (!match || !this.app.servesRepository(match[1], match[2])) {
      return "unknown";
    }
    const [, owner, repo, number] = match;
    try {
      const installationId = await this.app.installationFor(owner);
      const issue = await this.app.request<{
        state: string;
        state_reason?: string | null;
        pull_request?: { merged_at?: string | null };
      }>(
        installationId,
        "GET",
        `/repos/${owner}/${repo}/issues/${number}`,
        undefined,
        repo,
      );
      if (issue.state !== "closed") return "open";
      if (issue.pull_request) {
        return issue.pull_request.merged_at ? "landed" : "dropped";
      }
      return issue.state_reason === "not_planned" ||
        issue.state_reason === "duplicate"
        ? "dropped"
        : "landed";
    } catch {
      return "unknown";
    }
  }

  /**
   * Look at what a task waits on. All landed: carry on. One closed
   * without landing: ask on the issue, once. Otherwise keep waiting.
   */
  public async settle(
    taskId: string,
    /** Refs it was found waiting on, whose records go once it's settled. */
    refs: ReadonlyArray<string> = [],
    /** Work this pass resumed, by organization, not yet in the count. */
    started: Map<string, number> = new Map(),
  ): Promise<"resumed" | "asked" | "waiting" | "gone"> {
    const task = await this.coordinator.getTask(taskId);
    const waiting = task?.waiting;
    const on = waiting?.on ?? [];
    const forget = () => this.forget(taskId, [...refs, ...on]);
    if (!waiting || !on.length) {
      // Answered by a person, or no longer waiting: nothing to watch.
      await forget();
      return "gone";
    }
    // Merged and closed stay that way: once it all landed, only room is left.
    if (!waiting.landed) {
      const states = await Promise.all(
        on.map(async (ref) => ({ ref, state: await this.stateOf(ref) })),
      );
      const dropped = states.filter((s) => s.state === "dropped");
      if (dropped.length) {
        const claim = `${taskId}:${waiting.assignmentId}`;
        if (await this.coordinator.claimEvent("wait-dropped", claim)) {
          try {
            await this.ask(
              waiting.assignmentId,
              `${listed(dropped.map((d) => d.ref))} closed without landing. Should I go ahead without ${dropped.length === 1 ? "it" : "them"}, or wait for something else?\n\nReply here and I'll carry on.`,
            );
          } catch (error) {
            // Keep watching, so a retry or the sweep asks again.
            await this.coordinator.releaseEvent("wait-dropped", claim);
            throw error;
          }
          // Asked: it's a person's to answer now. Only the asker lets go, so
          // a settle racing it can't drop the rows before its ask lands.
          await forget();
        }
        return "asked";
      }
      if (states.some((s) => s.state !== "landed")) return "waiting";
    }
    // It all landed, but the card stays in the ready column until the
    // working column has room, counting what this pass already resumed.
    const owner = String(task.source.context?.owner ?? "").toLowerCase();
    const room = owner
      ? await this.coordinator.pools.drinking(owner)
      : undefined;
    if (room && room.used + (started.get(owner) ?? 0) >= room.limit) {
      if (!waiting.landed) {
        await this.coordinator.markWaitLanded(taskId, waiting.assignmentId);
      }
      return "waiting";
    }
    const how = await this.coordinator.answer(
      taskId,
      `${listed(on)} ${on.length === 1 ? "has" : "have"} landed. Start from the latest base branch and carry on with the task.`,
    );
    await forget();
    if (how) {
      started.set(owner, (started.get(owner) ?? 0) + 1);
      this.log({ msg: "kado.wait_resumed", taskId, on });
      return "resumed";
    }
    return "gone";
  }

  private async forget(taskId: string, refs: ReadonlyArray<string>) {
    for (const ref of new Set(refs.map((r) => r.toLowerCase()))) {
      await this.coordinator.removeWaitOn(ref, taskId);
    }
  }

  /** Ask whoever started the work, on its issue. */
  private async ask(assignmentId: string, text: string) {
    const from = await this.coordinator.getAssignment(assignmentId);
    const c = from?.source.context;
    if (!c?.owner || !c.repo || !c.installationId || !c.issueNumber) return;
    const asker = c.requestedBy ? `@${String(c.requestedBy)} ` : "";
    await this.app.request(
      Number(c.installationId),
      "POST",
      `/repos/${String(c.owner)}/${String(c.repo)}/issues/${Number(c.issueNumber)}/comments`,
      { body: `${asker}${text}` },
      String(c.repo),
    );
  }
}
