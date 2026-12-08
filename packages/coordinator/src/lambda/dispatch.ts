import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBBatchResponse, DynamoDBStreamEvent } from "aws-lambda";
import type { OutboxRecord } from "../coordinator";
import { getDispatcher } from "./runtime";

/**
 * Delivers outbox records as the table stream reports them. Failed records are
 * reported individually; the scheduled recovery redrives anything left.
 */
export const handler = async (
  event: DynamoDBStreamEvent,
): Promise<DynamoDBBatchResponse> => {
  const dispatcher = await getDispatcher();
  const batchItemFailures: DynamoDBBatchResponse["batchItemFailures"] = [];

  for (const record of event.Records) {
    const image = record.dynamodb?.NewImage;
    if (record.eventName !== "INSERT" || !image) continue;
    const item = unmarshall(image as Record<string, AttributeValue>);
    if (item.type !== "outbox") continue;

    const result = await dispatcher.dispatch([item as OutboxRecord]);
    if (result.failed.length > 0 && record.dynamodb?.SequenceNumber) {
      batchItemFailures.push({
        itemIdentifier: record.dynamodb.SequenceNumber,
      });
    }
  }
  return { batchItemFailures };
};
