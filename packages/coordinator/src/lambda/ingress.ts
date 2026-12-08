import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";
import { IngressProcessor } from "../ingress";
import {
  getCoordinator,
  getIntegrations,
  setInvocationDeadline,
} from "./runtime";

export const handler = async (
  event: SQSEvent,
  context?: Pick<Context, "getRemainingTimeInMillis">,
): Promise<SQSBatchResponse> => {
  // Turns answered while processing the batch must end before it does.
  setInvocationDeadline(
    context ? Date.now() + context.getRemainingTimeInMillis() : undefined,
  );
  return new IngressProcessor(
    getCoordinator(),
    await getIntegrations(),
  ).process(
    event.Records.map((record) => ({
      messageId: record.messageId,
      body: record.body,
    })),
  );
};
