import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  AssignmentSpec,
  Lease,
  ReconcileResponse,
  ResultRequest,
  Usage,
} from "@kado/protocol";

/**
 * One line per step of an attempt, written before the step's effect is relied
 * on. After a crash or sleep, the journal says how far the attempt got.
 */
export type JournalEntry =
  | { step: "claimed"; assignment: AssignmentSpec; lease: Lease }
  | { step: "started" }
  | {
      step: "workspace_ready";
      repoPath: string;
      workdir: string;
      branch: string;
      baseSha: string;
    }
  | {
      /** The workspace's other repositories, and the folder holding them. */
      step: "workspace_others_ready";
      projectDir: string;
      others: Array<{
        repository: string;
        repoPath: string;
        workdir: string;
        branch: string;
        baseSha: string;
      }>;
    }
  | {
      step: "agent_finished";
      status: string;
      summary: string;
      /** What the agent's runs cost so far, for a handback to report. */
      usage?: Usage;
    }
  | {
      step: "result_ready";
      result: Omit<ResultRequest, "commits">;
      bundlePath?: string;
      headSha?: string;
      branch?: string;
      baseSha?: string;
    }
  | { step: "result_uploaded"; state: string }
  | { step: "lost_lease"; reason: string }
  | {
      step: "interrupted";
      reason: string;
      /** Why: the machine shutting down, or the run's time limit. */
      handback?: "shutdown" | "time_limit";
      /** Work in progress saved before handing back, when there was any. */
      partial?: { headSha: string; branch: string; baseSha: string };
      /** The same for each of the workspace's other repositories. */
      partialOthers?: Array<{
        repository: string;
        headSha: string;
        branch: string;
        baseSha: string;
        bundlePath: string;
        changesPath: string;
      }>;
    }
  | { step: "reconciled"; decision: ReconcileResponse["decision"] };

export type JournalRecord = JournalEntry & { at: string };

/**
 * Every attempt has its own journal, so a retry of the same assignment never
 * reads an earlier attempt's records.
 */
export interface AttemptKey {
  readonly assignmentId: string;
  readonly attemptId: string;
}

const DONE_STEPS = new Set(["result_uploaded", "reconciled"]);

export class Journal {
  private readonly dir: string;

  public constructor(stateDir: string) {
    this.dir = join(stateDir, "journal");
  }

  private base(key: AttemptKey): string {
    return join(this.dir, `${key.assignmentId}.${key.attemptId}`);
  }

  public bundlePath(key: AttemptKey): string {
    return `${this.base(key)}.bundle`;
  }

  public changesPath(key: AttemptKey): string {
    return `${this.base(key)}.changes.json`;
  }

  /** Where interrupted work in progress is saved before it is handed back. */
  public partialBundlePath(key: AttemptKey): string {
    return `${this.base(key)}.partial.bundle`;
  }

  public partialChangesPath(key: AttemptKey): string {
    return `${this.base(key)}.partial.changes.json`;
  }

  public async append(key: AttemptKey, entry: JournalEntry): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(
      `${this.base(key)}.jsonl`,
      `${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`,
    );
  }

  public async read(key: AttemptKey): Promise<Array<JournalRecord>> {
    try {
      const text = await readFile(`${this.base(key)}.jsonl`, "utf8");
      return text
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as JournalRecord];
          } catch {
            // A torn final line from a crash mid-write.
            return [];
          }
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * Attempts that never reached an upload or reconciliation, oldest first.
   */
  public async unfinished(): Promise<Array<AttemptKey>> {
    let files: Array<string>;
    try {
      files = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const pending: Array<AttemptKey & { at: string }> = [];
    for (const file of files) {
      const match = /^(.+)\.(att_[^.]+)\.jsonl$/.exec(file);
      if (!match) continue;
      const key = { assignmentId: match[1], attemptId: match[2] };
      const records = await this.read(key);
      const last = records[records.length - 1];
      if (last && !DONE_STEPS.has(last.step)) {
        pending.push({ ...key, at: records[0]?.at ?? "" });
      }
    }
    return pending
      .sort((a, b) => a.at.localeCompare(b.at))
      .map(({ assignmentId, attemptId }) => ({ assignmentId, attemptId }));
  }

  public async remove(key: AttemptKey): Promise<void> {
    for (const path of [
      `${this.base(key)}.jsonl`,
      this.bundlePath(key),
      this.changesPath(key),
      this.partialBundlePath(key),
      this.partialChangesPath(key),
    ]) {
      await rm(path, { force: true });
    }
  }
}
