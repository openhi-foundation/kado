import type { GuardDenial, RunGuardInfo } from "@kado/protocol";
import type { WiredCoordinatorContext } from "../substrate/middleware/context";
import type { StoredTableItem } from "../substrate/middleware/store";
import type { RepositoryReader } from "../substrate/types/common";
import type { HeldRecord } from "../substrate/types/guard";
import type { WorkerRecord } from "../substrate/types/org";
import type { OutboxRecord } from "../substrate/types/task";
import { egressForOwners, runGuardInfo, workerEgress } from "./egress";
import {
  allowOutbound,
  countGuarded,
  denyRun,
  recordGuardEvent,
} from "./enforcement";
import { noteGuardStop } from "./guard-stop";
import { getHeld, putHeld, takeHeld } from "./held-store";

export class Guard {
  public constructor(private readonly ctx: WiredCoordinatorContext) {}

  /** Record or clear a task's guard stop and return the previous stop. */
  public noteGuardStop(
    taskId: string,
    stop: Parameters<typeof noteGuardStop>[2],
  ): ReturnType<typeof noteGuardStop> {
    return noteGuardStop(this.ctx, taskId, stop);
  }

  public runGuardInfo(
    assignment: { readonly repository: string },
    readRepository: RepositoryReader = this.ctx.readRepository,
  ): Promise<RunGuardInfo> {
    return runGuardInfo(this.ctx, assignment, readRepository);
  }

  /**
   * The extra egress hosts of the Kado orgs these GitHub owners belong to,
   * on top of the base allowlist, each once.
   */
  public egressForOwners(
    owners: ReadonlyArray<string>,
  ): Promise<Array<string>> {
    return egressForOwners(this.ctx, owners);
  }

  /**
   * The extra egress hosts for a worker's own egress proxy.
   */
  public workerEgress(
    worker: WorkerRecord,
    owners: ReadonlyArray<string> = [],
  ): Promise<Array<string>> {
    return workerEgress(this.ctx, worker, owners);
  }

  /** Keep something the guard held until a person decides, or it expires. */
  public putHeld(record: HeldRecord): Promise<void> {
    return putHeld(this.ctx, record);
  }

  public getHeld(id: string): Promise<HeldRecord | undefined> {
    return getHeld(this.ctx, id);
  }

  /**
   * Take a held action to decide on it, so a second answer does nothing.
   * Undefined when it's gone already.
   */
  public takeHeld(id: string): Promise<HeldRecord | undefined> {
    return takeHeld(this.ctx, id);
  }

  /**
   * Add to a run's guard counts (comments, issues) and return the new
   * totals, counted atomically so parallel calls can't both slip under.
   */
  public countGuarded(
    assignmentId: string,
    counts: Record<string, number>,
  ): Promise<Record<string, number>> {
    return countGuarded(this.ctx, assignmentId, counts);
  }

  /**
   * One of the guard's decisions, in the run's events beside what the
   * worker sends. Never the action's content.
   */
  public recordGuardEvent(
    assignmentId: string,
    data: StoredTableItem,
  ): Promise<void> {
    return recordGuardEvent(this.ctx, assignmentId, data);
  }

  /**
   * The guard refused one of the run's actions: its worker hears it on
   * the next heartbeat and stops the run with needs_permission. The first
   * refusal is the one kept.
   */
  public denyRun(assignmentId: string, denial: GuardDenial): Promise<void> {
    return denyRun(this.ctx, assignmentId, denial);
  }

  /**
   * Let a run's held publish through, and deliver its outbox record again:
   * a person allowed what the outbound scan held.
   */
  public allowOutbound(
    record: OutboxRecord,
    fingerprint: string,
  ): Promise<void> {
    return allowOutbound(this.ctx, record, fingerprint);
  }
}
