import {
  BatchWriteCommand,
  DeleteCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { NestLedger } from "./contextnest";
import { kadoOrgPk } from "./table";

const prefix = (account: string) => `NESTDOC#${account.toLowerCase()}#`;

/**
 * What Kado wrote into each connected nest, in the coordinator's table: one
 * item per document id, under its Kado org, holding the checksum of the text
 * Kado wrote. Nothing of it is in the nest, where a person could forge it.
 */
export class DynamoNestLedger implements NestLedger {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  public async list(
    kadoOrg: string,
    account: string,
  ): Promise<ReadonlyMap<string, string>> {
    const found = new Map<string, string>();
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
          ExpressionAttributeValues: {
            ":pk": kadoOrgPk(kadoOrg),
            ":sk": prefix(account),
          },
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      for (const item of page.Items ?? []) {
        found.set(String(item.docId), String(item.checksum));
      }
      start = page.LastEvaluatedKey;
    } while (start);
    return found;
  }

  public async record(
    kadoOrg: string,
    account: string,
    id: string,
    checksum: string,
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: kadoOrgPk(kadoOrg),
          sk: `${prefix(account)}${id}`,
          docId: id,
          checksum,
        },
      }),
    );
  }

  public async drop(
    kadoOrg: string,
    account: string,
    id: string,
  ): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { pk: kadoOrgPk(kadoOrg), sk: `${prefix(account)}${id}` },
      }),
    );
  }

  public async clear(kadoOrg: string, account: string): Promise<void> {
    // In batches, with leftovers retried, and safe to run again after a
    // failure: whatever is still listed is deleted on the next call.
    const keys = [...(await this.list(kadoOrg, account)).keys()].map((id) => ({
      pk: kadoOrgPk(kadoOrg),
      sk: `${prefix(account)}${id}`,
    }));
    for (let i = 0; i < keys.length; i += 25) {
      let pending: Array<Record<string, unknown>> = keys
        .slice(i, i + 25)
        .map((Key) => ({ DeleteRequest: { Key } }));
      for (let attempt = 0; pending.length; attempt++) {
        if (attempt >= 5) {
          throw new Error("the nest ledger could not be fully cleared");
        }
        const out = await this.client.send(
          new BatchWriteCommand({
            RequestItems: { [this.tableName]: pending as never },
          }),
        );
        pending = (out.UnprocessedItems?.[this.tableName] ?? []) as never;
      }
    }
  }
}
