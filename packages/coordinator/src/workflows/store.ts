import {
  GetCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { WorkflowRunRecord } from "@kado/protocol";
import { isConditionalFailure } from "../errors";
import { INDEX, key as tableKey, TABLE_KEYS } from "../table";
import { inRunOrder, runSettled, type WorkflowRunStore } from "./runner";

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
    return Item?.record as WorkflowRunRecord | undefined;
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
        records.push(item.record as WorkflowRunRecord);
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
        records.push(item.record as WorkflowRunRecord);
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
