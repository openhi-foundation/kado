import {
  GetCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import {
  ExpectedResult,
  GflNodeAction,
  JsonValue,
  RunStatus,
  StepKind,
  WorkflowArtifact,
  WorkflowChange,
  WorkflowEngine,
  WorkflowEvidence,
  WorkflowInputs,
  WorkflowRunEvent,
  type Lane,
  type ResolvedWorkflow,
  type WorkflowEdge,
  type WorkflowRunRecord,
  type WorkflowStep,
} from "@kado/protocol";
import { z } from "zod";
import { isConditionalFailure } from "../errors";
import { INDEX, key as tableKey, TABLE_KEYS } from "../table";
import { inRunOrder, runSettled, type WorkflowRunStore } from "./runner";

const LaneSchema: z.ZodType<Lane> = z.object({
  role: z.string().min(1),
  name: z.string().min(1),
  people: z.array(z.string()),
});

const WorkflowEdgeSchema: z.ZodType<WorkflowEdge> = z.object({
  label: z.string().optional(),
  to: z.string().min(1),
});

const WorkflowStepSchema: z.ZodType<WorkflowStep> = z.object({
  id: z.string().min(1),
  title: z.string(),
  description: z.string().optional(),
  kind: StepKind,
  role: z.string().optional(),
  variables: z.record(z.string(), JsonValue).optional(),
  action: GflNodeAction.optional(),
  actions: z.array(GflNodeAction).optional(),
  requires: z.array(z.string()).optional(),
  ensures: z.array(z.string()).optional(),
  properties: z.array(z.string()).optional(),
  diagram: z.string().optional(),
  next: z.array(WorkflowEdgeSchema),
});

const ResolvedWorkflowSchema: z.ZodType<ResolvedWorkflow> = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  lanes: z.array(LaneSchema),
  start: z.string().min(1),
  steps: z.array(WorkflowStepSchema),
  variables: z.record(z.string(), JsonValue).optional(),
  requires: z.array(z.string()).optional(),
  ensures: z.array(z.string()).optional(),
  properties: z.array(z.string()).optional(),
  engine: WorkflowEngine,
  expected: ExpectedResult,
});

const WorkflowRunRecordSchema: z.ZodType<WorkflowRunRecord> = z.object({
  key: z.string().min(1),
  card: z.string().min(1),
  workflow: ResolvedWorkflowSchema,
  inputs: WorkflowInputs,
  startStep: z.string().min(1),
  step: z.string().optional(),
  columns: z.record(z.string(), z.string()),
  externalRunId: z.string().min(1),
  version: z.string().min(1),
  status: RunStatus,
  // Starts at -1 before the first provider report (sequence 0).
  sequence: z.int().min(-1),
  artifacts: z.array(WorkflowArtifact),
  evidence: z.array(WorkflowEvidence),
  change: WorkflowChange.optional(),
  events: z.array(WorkflowRunEvent),
  effects: z.array(z.string()),
  resumes: z.int().min(0),
  board: z.string().optional(),
  surface: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  reviewRequestedAt: z.string().optional(),
});

const parseWorkflowRunRecord = (
  raw: unknown,
  context: string,
): WorkflowRunRecord => {
  const parsed = WorkflowRunRecordSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue
      ? `${issue.path.join(".")}: ${issue.message}`
      : "invalid";
    throw new Error(`Malformed workflow run record (${context}): ${where}`);
  }
  return parsed.data;
};

/** The card a run key was derived from: everything before the first bar. */
const cardOf = (runKey: string) => runKey.slice(0, runKey.indexOf("|"));

/**
 * Workflow runs in the coordinator's table, so a restart, or another
 * instance, finds the same runs and the same record of what was already done.
 * A run is created once per key; every later write replaces the record whole,
 * so callers serialize writes to one card (see `WorkflowCards`).
 */
export class DynamoWorkflowRunStore implements WorkflowRunStore {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  public async get(runKey: string) {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: tableKey.workflowRun(cardOf(runKey), runKey),
        ConsistentRead: true,
      }),
    );
    return Item?.record === undefined
      ? undefined
      : parseWorkflowRunRecord(Item.record, runKey);
  }

  public async create(record: WorkflowRunRecord) {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: this.item(record),
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  public async put(record: WorkflowRunRecord) {
    await this.client.send(
      new PutCommand({ TableName: this.tableName, Item: this.item(record) }),
    );
  }

  public async list(card: string) {
    const records: Array<WorkflowRunRecord> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :run)",
          ExpressionAttributeValues: {
            ":pk": `WFCARD#${card}`,
            ":run": "RUN#",
          },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const item of page.Items ?? []) {
        records.push(parseWorkflowRunRecord(item.record, `card:${card}`));
      }
      start = page.LastEvaluatedKey;
    } while (start);
    return inRunOrder(records);
  }

  /** Runs not settled, read through the sparse index. */
  public async open() {
    const records: Array<WorkflowRunRecord> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: TABLE_KEYS.index,
          KeyConditionExpression: "gsi1pk = :open",
          ExpressionAttributeValues: { ":open": INDEX.workflows },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of page.Items ?? []) {
        records.push(parseWorkflowRunRecord(item.record, "open"));
      }
      start = page.LastEvaluatedKey;
    } while (start);
    return records;
  }

  private item(record: WorkflowRunRecord) {
    return {
      ...tableKey.workflowRun(record.card, record.key),
      type: "workflow_run",
      record,
      // Only runs with something left to do sit in the index.
      ...(runSettled(record)
        ? {}
        : { gsi1pk: INDEX.workflows, gsi1sk: record.key }),
    };
  }
}
