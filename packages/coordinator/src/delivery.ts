import type { Coordinator, OutboxRecord } from "./coordinator";

/**
 * Sends a status update back to the surface a task came from. Implementations
 * must be idempotent for one outbox record: a status message is edited in
 * place, so delivering the same record twice shows the same thing.
 */
export interface DeliveryTarget {
  readonly kind: string;
  deliver(record: OutboxRecord): Promise<void>;
}

/**
 * Records updates in the log. Used for operator-created tasks, which have no
 * conversation to reply to, and until an integration is connected.
 */
export class LogDeliveryTarget implements DeliveryTarget {
  public readonly kind = "log";

  public constructor(
    private readonly write: (line: string) => void = (line) =>
      console.log(line),
  ) {}

  public async deliver(record: OutboxRecord): Promise<void> {
    this.write(
      JSON.stringify({
        msg: "kado.status",
        taskId: record.taskId,
        assignmentId: record.assignmentId,
        state: record.state,
        reason: record.reason,
        source: record.source,
      }),
    );
  }
}

export interface DispatchResult {
  readonly delivered: number;
  readonly failed: Array<{ outboxId: string; error: string }>;
}

/**
 * Tries before a delivery is parked. Each try of a large publish can cost
 * hundreds of GitHub calls, all from one installation's hourly limit.
 */
export const MAX_DELIVERY_ATTEMPTS = 5;

export class Dispatcher {
  private readonly targets = new Map<string, DeliveryTarget>();

  public constructor(
    private readonly coordinator: Coordinator,
    targets: ReadonlyArray<DeliveryTarget>,
    private readonly fallback: DeliveryTarget = new LogDeliveryTarget(),
  ) {
    for (const target of targets) this.targets.set(target.kind, target);
  }

  public async dispatch(
    records: ReadonlyArray<OutboxRecord>,
  ): Promise<DispatchResult> {
    let delivered = 0;
    const failed: Array<{ outboxId: string; error: string }> = [];
    for (const record of records) {
      if (record.deliveredAt) continue;
      const target = this.targets.get(record.source.kind) ?? this.fallback;
      const attempts = await this.coordinator.startDelivery(record.outboxId);
      if (attempts > MAX_DELIVERY_ATTEMPTS) {
        const reason = `gave up after ${MAX_DELIVERY_ATTEMPTS} attempts`;
        await this.coordinator.parkDelivery(record.outboxId, reason);
        console.error(
          JSON.stringify({
            msg: "kado.delivery_parked",
            outboxId: record.outboxId,
            taskId: record.taskId,
            assignmentId: record.assignmentId,
            reason,
          }),
        );
        continue;
      }
      try {
        await target.deliver(record);
        if (await this.coordinator.markDelivered(record.outboxId)) delivered++;
      } catch (error) {
        failed.push({
          outboxId: record.outboxId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { delivered, failed };
  }

  /**
   * Backstop for records the stream dispatcher missed or failed on.
   */
  public async redrive(olderThanMs = 60_000): Promise<DispatchResult> {
    return this.dispatch(await this.coordinator.pendingOutbox(olderThanMs));
  }
}
