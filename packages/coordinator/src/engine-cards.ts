import {
  GetCommand,
  PutCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { Task } from "@openhi/types";
import { z } from "zod";
import { CoordinatorError, isConditionalFailure } from "./errors";
import { newId, newSecret, safeEqual, sha256 } from "./ids";
import { key } from "./table";

/*
 * Cards an outside workflow engine (Temporal, others) hands to
 * Kado. The engine holds a connection scoped to one Kado org: it can create
 * a card for a role, change who it waits on, resume it with more context and
 * read the outcome, and nothing outside that org. A card is kept as the
 * fields below and shown as an OHIR Task (`toTask`); what OHIR has no field
 * for goes in Kado extensions.
 */

const EXT = "https://kado.openhi.org/StructureDefinition";
const ENGINE_SYSTEM = "https://kado.openhi.org/engine";

export const ENGINE_TOKEN_PREFIX = "ket_";

const Id = z.string().min(1).max(200);

/** The most a step's inputs, a result's output or resume inputs may weigh, serialized. */
export const MAX_JSON_BYTES = 64 * 1024;

const Json = z
  .record(z.string(), z.unknown())
  .refine((v) => Buffer.byteLength(JSON.stringify(v)) <= MAX_JSON_BYTES, {
    message: `too large: at most ${MAX_JSON_BYTES} bytes serialized`,
  });

/** A context ref is an https URL or a Kado-internal id (no scheme, no colon). */
const isContextRef = (ref: string) => {
  if (/^https:\/\/[^\s/]+/i.test(ref)) {
    try {
      return new URL(ref).protocol === "https:";
    } catch {
      return false;
    }
  }
  return /^[\w][\w.-]*(\/[\w.-]+)*$/.test(ref);
};

/** How a card ended, in the words an engine's own log can replay. */
export const ENGINE_OUTCOMES = [
  "done",
  "approved",
  "rejected",
  "pause",
  "approve",
  "route",
  "fail",
] as const;
export const EngineOutcome = z.enum(ENGINE_OUTCOMES);
export type EngineOutcome = z.infer<typeof EngineOutcome>;

/** What the engine sends to hand Kado a step. */
export const HandOffRequest = z.object({
  runId: Id,
  stepId: Id,
  /** The process (workflow) the run belongs to. */
  process: Id,
  /** The role the step is for. */
  role: Id,
  /** People (GitHub logins) it is assigned to, when the engine knows. */
  assignees: z.array(Id).max(20).default([]),
  title: z.string().min(1).max(300),
  description: z.string().max(10_000).optional(),
  /** The step's inputs. */
  inputs: Json.default({}),
  /** References to the context the step needs: links, ids, paths. */
  context: z
    .array(
      z.object({
        ref: z.string().min(1).max(2_000).refine(isContextRef, {
          message: "ref must be an https URL or a Kado id",
        }),
        label: z.string().max(200).optional(),
      }),
    )
    .max(100)
    .default([])
    .refine((c) => Buffer.byteLength(JSON.stringify(c)) <= MAX_JSON_BYTES, {
      message: `too large: at most ${MAX_JSON_BYTES} bytes serialized`,
    }),
});
export type HandOffRequest = z.infer<typeof HandOffRequest>;

export const AssignRequest = z
  .object({
    role: Id.optional(),
    assignees: z.array(Id).max(20).optional(),
  })
  .refine((v) => v.role !== undefined || v.assignees !== undefined, {
    message: "give a role or assignees",
  });
export type AssignRequest = z.infer<typeof AssignRequest>;

/** The engine adds inputs or context to a card that's waiting on it. */
export const ResumeRequest = z.object({
  inputs: Json.default({}),
  context: HandOffRequest.shape.context,
});
export type ResumeRequest = z.infer<typeof ResumeRequest>;

/** What Kado records when the card's work is decided. */
export const OutcomeRequest = z.object({
  outcome: EngineOutcome,
  /** The result: the step's outputs. */
  output: Json.default({}),
  /** What was found when the outcome is `pause`, `route` or `fail`. */
  reason: z.string().max(2_000).optional(),
  /** Who decided it. */
  by: Id.optional(),
});
export type OutcomeRequest = z.infer<typeof OutcomeRequest>;

export type EngineCardStatus = "requested" | "on-hold" | "completed" | "failed";

/**
 * The structured outcome an engine appends to its event log. `eventId` is
 * stable, so a replay of the same card yields the same event.
 */
export interface BoundaryOutcome {
  readonly eventId: string;
  readonly card: string;
  readonly runId: string;
  readonly stepId: string;
  readonly outcome: EngineOutcome;
  /** `pause`, `approve` (needs approval) and `route` ask the engine to escalate. */
  readonly escalation?: "pause" | "approve" | "route";
  readonly output: Record<string, unknown>;
  readonly reason?: string;
  readonly by?: string;
  readonly at: string;
}

export interface EngineCard {
  readonly id: string;
  readonly org: string;
  readonly engine: string;
  /** The connection that created the card; only it can read or change it. */
  readonly engineId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly process: string;
  readonly role: string;
  readonly assignees: ReadonlyArray<string>;
  readonly title: string;
  readonly description?: string;
  readonly inputs: Record<string, unknown>;
  readonly context: HandOffRequest["context"];
  readonly status: EngineCardStatus;
  /** Who the card is waiting on: its people, else its role. */
  readonly waitingOn: string;
  readonly fingerprint: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly result?: BoundaryOutcome;
}

/** An engine's connection, as stored. The token's secret is never kept. */
export interface EngineConnection {
  readonly id: string;
  readonly org: string;
  readonly name: string;
  readonly secretHash: string;
  readonly status: "active" | "revoked";
  readonly createdAt: string;
}

/** What a request from an authenticated engine acts as. */
export type EngineIdentity = Pick<EngineConnection, "id" | "org" | "name">;

const ESCALATIONS: Partial<
  Record<EngineOutcome, "pause" | "approve" | "route">
> = { pause: "pause", approve: "approve", route: "route" };

/** A JSON tuple, so no run id and step id can read as another pair. */
const cardId = (engineId: string, runId: string, stepId: string) =>
  `card_${sha256(JSON.stringify([engineId, runId, stepId])).slice(0, 24)}`;

/** JSON with object keys sorted, so key order never makes a retry differ. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );

/** What identifies a hand-off's content, so a changed retry is noticed. */
const fingerprintOf = (r: HandOffRequest) =>
  sha256(
    canonical([
      r.process,
      r.role,
      r.title,
      r.description ?? null,
      r.assignees,
      r.inputs,
      r.context,
    ]),
  );

const waitingOn = (assignees: ReadonlyArray<string>, role: string) =>
  assignees.length > 0 ? assignees.map((a) => `@${a}`).join(", ") : role;

export class EngineCards {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** Connects an engine to a Kado org; the token is shown once. */
  public async connect(
    org: string,
    name: string,
  ): Promise<{ id: string; token: string }> {
    const id = newId("eng").slice(4);
    const secret = newSecret();
    const connection: EngineConnection = {
      id,
      org: org.toLowerCase(),
      name,
      secretHash: sha256(secret),
      status: "active",
      createdAt: this.now(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.engine(id), type: "engine", connection },
      }),
    );
    return { id, token: `${ENGINE_TOKEN_PREFIX}${id}.${secret}` };
  }

  /** Cuts an engine off; its token stops working at once. */
  public async revoke(org: string, id: string): Promise<void> {
    const found = await this.connection(id);
    if (!found || found.org !== org.toLowerCase()) {
      throw new CoordinatorError("not_found", "no such engine connection");
    }
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.engine(id),
          type: "engine",
          connection: { ...found, status: "revoked" },
        },
      }),
    );
  }

  public async authenticate(token: string): Promise<EngineIdentity> {
    const body = token.startsWith(ENGINE_TOKEN_PREFIX)
      ? token.slice(ENGINE_TOKEN_PREFIX.length)
      : "";
    const dot = body.indexOf(".");
    const found =
      dot > 0 && dot < body.length - 1
        ? await this.connection(body.slice(0, dot))
        : undefined;
    if (
      !found ||
      found.status !== "active" ||
      !safeEqual(found.secretHash, sha256(body.slice(dot + 1)))
    ) {
      throw new CoordinatorError("unauthorized", "invalid engine token");
    }
    return { id: found.id, org: found.org, name: found.name };
  }

  /**
   * Creates the card for a run's step, once. A repeat of the same run and
   * step returns the card already there, with whatever outcome it has.
   */
  public async handOff(
    engine: EngineIdentity,
    request: HandOffRequest,
  ): Promise<{ card: EngineCard; duplicate: boolean }> {
    const id = cardId(engine.id, request.runId, request.stepId);
    const at = this.now();
    const card: EngineCard = {
      id,
      org: engine.org,
      engine: engine.name,
      engineId: engine.id,
      runId: request.runId,
      stepId: request.stepId,
      process: request.process,
      role: request.role,
      assignees: request.assignees,
      title: request.title,
      ...(request.description ? { description: request.description } : {}),
      inputs: request.inputs,
      context: request.context,
      status: "requested",
      waitingOn: waitingOn(request.assignees, request.role),
      fingerprint: fingerprintOf(request),
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.engineCard(engine.org, id),
            type: "engine_card",
            card,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return { card, duplicate: false };
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
    const existing = await this.get(engine, id);
    if (existing.fingerprint !== card.fingerprint) {
      throw new CoordinatorError(
        "conflict",
        `step ${request.stepId} of run ${request.runId} was already handed over with different content; a duplicate delivery must repeat the first one exactly`,
      );
    }
    return { card: existing, duplicate: true };
  }

  /**
   * A card the engine itself created; another org's or another engine's is
   * not found.
   */
  public async get(
    engine: Pick<EngineIdentity, "org" | "id">,
    id: string,
  ): Promise<EngineCard> {
    const card = await this.load(engine.org, id);
    if (card.engineId !== engine.id) {
      throw new CoordinatorError("not_found", "no such card");
    }
    return card;
  }

  private async load(org: string, id: string): Promise<EngineCard> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.engineCard(org, id),
        ConsistentRead: true,
      }),
    );
    if (!Item) throw new CoordinatorError("not_found", "no such card");
    return Item.card as EngineCard;
  }

  /** Changes the role or the people a card waits on. */
  public async assign(
    engine: EngineIdentity,
    id: string,
    request: AssignRequest,
  ): Promise<EngineCard> {
    return this.change(engine, id, (card) => {
      if (card.status === "completed" || card.status === "failed") {
        throw new CoordinatorError("conflict", "the card is already decided");
      }
      const role = request.role ?? card.role;
      const assignees = request.assignees ?? card.assignees;
      return {
        ...card,
        role,
        assignees,
        waitingOn: waitingOn(assignees, role),
      };
    });
  }

  /** The engine resumes a card that paused, with more inputs and context. */
  public async resume(
    engine: EngineIdentity,
    id: string,
    request: ResumeRequest,
  ): Promise<EngineCard> {
    return this.change(engine, id, (card) => {
      if (card.status !== "on-hold") {
        throw new CoordinatorError("conflict", "the card is not paused");
      }
      const { result: _paused, ...rest } = card;
      return {
        ...rest,
        status: "requested",
        inputs: { ...card.inputs, ...request.inputs },
        context: [...card.context, ...request.context],
        waitingOn: waitingOn(card.assignees, card.role),
      };
    });
  }

  /**
   * Records how the card's work was decided. Saying the same thing again is
   * fine; a different outcome for a decided card is a conflict.
   */
  public async decide(
    org: string,
    id: string,
    request: OutcomeRequest,
  ): Promise<EngineCard> {
    return this.change({ org }, id, (card) => {
      if (card.status === "completed" || card.status === "failed") {
        if (card.result?.outcome === request.outcome) return card;
        throw new CoordinatorError("conflict", "the card is already decided");
      }
      // The same escalation again is a repeat, not a new event.
      if (
        card.status === "on-hold" &&
        card.result?.outcome === request.outcome
      ) {
        return card;
      }
      const at = this.now();
      const escalation = ESCALATIONS[request.outcome];
      const result: BoundaryOutcome = {
        eventId: `${card.id}:${card.version + 1}`,
        card: card.id,
        runId: card.runId,
        stepId: card.stepId,
        outcome: request.outcome,
        ...(escalation ? { escalation } : {}),
        output: request.output,
        ...(request.reason ? { reason: request.reason } : {}),
        ...(request.by ? { by: request.by } : {}),
        at,
      };
      const status: EngineCardStatus = escalation
        ? "on-hold"
        : request.outcome === "fail"
          ? "failed"
          : "completed";
      return {
        ...card,
        status,
        waitingOn:
          status === "on-hold"
            ? "the engine"
            : waitingOn(card.assignees, card.role),
        result,
      };
    });
  }

  private async connection(id: string) {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.engine(id),
        ConsistentRead: true,
      }),
    );
    return Item?.connection as EngineConnection | undefined;
  }

  /** Read, change and write back on the version read, retrying on a race. */
  private async change(
    scope: { org: string; id?: string },
    id: string,
    apply: (card: EngineCard) => EngineCard,
  ): Promise<EngineCard> {
    const { org } = scope;
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.load(org, id);
      if (scope.id !== undefined && current.engineId !== scope.id) {
        throw new CoordinatorError("not_found", "no such card");
      }
      const next = apply(current);
      if (next === current) return current;
      const updated: EngineCard = {
        ...next,
        version: current.version + 1,
        updatedAt: this.now(),
      };
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              ...key.engineCard(org, id),
              type: "engine_card",
              card: updated,
            },
            ConditionExpression: "card.version = :v",
            ExpressionAttributeValues: { ":v": current.version },
          }),
        );
        return updated;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
      }
    }
    throw new CoordinatorError("conflict", "the card changed; try again");
  }
}

const TASK_STATUS: Record<EngineCardStatus, Task["status"]> = {
  requested: "requested",
  "on-hold": "on-hold",
  completed: "completed",
  failed: "failed",
};

const ext = (name: string, value: string) => ({
  url: `${EXT}/${name}`,
  valueString: value,
});

/** A card as the OHIR Task it is shown as. */
export const toTask = (card: EngineCard): Task => ({
  resourceType: "Task",
  id: card.id,
  identifier: [
    { system: `${ENGINE_SYSTEM}/${card.engine}/run`, value: card.runId },
    { system: `${ENGINE_SYSTEM}/${card.engine}/step`, value: card.stepId },
  ],
  instantiatesCanonical: card.process,
  groupIdentifier: {
    system: `${ENGINE_SYSTEM}/${card.engine}`,
    value: card.runId,
  },
  status: TASK_STATUS[card.status],
  intent: "order",
  description: card.title,
  authoredOn: card.createdAt,
  lastModified: card.updatedAt,
  requester: {
    type: "Organization",
    identifier: { system: ENGINE_SYSTEM, value: card.engine },
    display: card.engine,
  },
  performerType: [{ text: card.role }],
  ...(card.assignees[0]
    ? {
        owner: {
          type: "Person",
          identifier: {
            system: "https://github.com",
            value: card.assignees[0],
          },
          display: card.assignees[0],
        },
      }
    : {}),
  input: [
    ...Object.entries(card.inputs).map(([name, value]) => ({
      type: { text: name },
      valueString: typeof value === "string" ? value : JSON.stringify(value),
    })),
    ...card.context.map((c) => ({
      type: { text: c.label ?? "context" },
      valueString: c.ref,
    })),
  ],
  ...(card.result
    ? {
        output: Object.entries(card.result.output).map(([name, value]) => ({
          type: { text: name },
          valueString:
            typeof value === "string" ? value : JSON.stringify(value),
        })),
      }
    : {}),
  extension: [
    ext("engine", card.engine),
    ext("process", card.process),
    ext("engine-run", card.runId),
    ext("engine-step", card.stepId),
    ext("waiting-on", card.waitingOn),
    ...(card.result ? [ext("outcome", card.result.outcome)] : []),
  ],
});

/** What the engine gets back for a card. */
export const present = (card: EngineCard) => ({
  id: card.id,
  status: card.status,
  waitingOn: card.waitingOn,
  origin: {
    engine: card.engine,
    process: card.process,
    runId: card.runId,
    stepId: card.stepId,
  },
  ...(card.result ? { result: card.result } : {}),
  task: toTask(card),
});
