import { z } from "zod";
import type { Coordinator, CreateTaskInput } from "./coordinator";
import { CoordinatorError } from "./errors";

export interface IncomingRequest {
  readonly headers: Record<string, string | undefined>;
  readonly body: string;
}

/**
 * The normalized form of an accepted integration event, as queued for
 * processing.
 */
export interface IngressEnvelope {
  readonly source: string;
  readonly deliveryId: string;
  readonly receivedAt: string;
  readonly payload: unknown;
}

/** An envelope as queued; its payload is read by the integration it names. */
export const QueuedEnvelope = z.object({
  source: z.string(),
  deliveryId: z.string(),
  receivedAt: z.string(),
  payload: z.unknown(),
});

/** An answer given at once instead of queueing, such as Slack's URL check. */
export interface IngressReply {
  readonly reply: {
    readonly status: number;
    readonly body: unknown;
    readonly headers?: Record<string, string>;
  };
}

export const isReply = (
  value: IngressEnvelope | IngressReply,
): value is IngressReply => "reply" in value;

/**
 * One coordination surface. `verify` runs before the event is acknowledged;
 * `normalize` runs asynchronously from the queue and returns the task to
 * create, or undefined when the event is not a request for work (including
 * Kado's own messages, which must never start new work).
 */
export interface Integration {
  readonly source: string;
  /** The status a queued event is acknowledged with; 202 unless set. */
  readonly acknowledge?: number;
  verify(request: IncomingRequest): Promise<IngressEnvelope | IngressReply>;
  normalize(envelope: IngressEnvelope): Promise<CreateTaskInput | undefined>;
  /**
   * Take a task instead of creating it, such as a card a workflow runs.
   * True when taken.
   */
  claim?(task: CreateTaskInput): Promise<boolean>;
  /** The end of an OAuth install, for surfaces installed that way. */
  oauth?(
    query: Record<string, string | undefined>,
  ): Promise<IngressReply["reply"]>;
}

export class IntegrationRegistry {
  private readonly integrations = new Map<string, Integration>();

  public constructor(integrations: ReadonlyArray<Integration> = []) {
    for (const integration of integrations) {
      this.integrations.set(integration.source, integration);
    }
  }

  /** The integration for a source, if this installation has one. */
  public find(source: string): Integration | undefined {
    return this.integrations.get(source);
  }

  public get(source: string): Integration {
    const integration = this.integrations.get(source);
    if (!integration) {
      throw new CoordinatorError("not_found", `no integration ${source}`);
    }
    return integration;
  }
}

export interface QueueRecord {
  readonly messageId: string;
  readonly body: string;
}

/**
 * Turns queued envelopes into tasks. Reports failed records individually so a
 * batch never acknowledges a failure or replays a success.
 */
export class IngressProcessor {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly registry: IntegrationRegistry,
  ) {}

  public async process(
    records: ReadonlyArray<QueueRecord>,
  ): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> {
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];
    for (const record of records) {
      try {
        const envelope: IngressEnvelope = QueuedEnvelope.parse(
          JSON.parse(record.body),
        );
        const integration = this.registry.get(envelope.source);
        const task = await integration.normalize(envelope);
        if (task && !(await integration.claim?.(task))) {
          await this.coordinator.createTask(task);
        }
      } catch (error) {
        console.error(
          JSON.stringify({
            msg: "kado.ingress_failed",
            messageId: record.messageId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  }
}
