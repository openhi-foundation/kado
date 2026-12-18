import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import type { IngressEnvelope } from "../../../ingress";
import { QueuedEnvelope } from "../../../ingress";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { strip } from "../../../substrate/utils/dynamo";

export const claimHeldRequest = async (
  ctx: CoordinatorContext,
  rowKey: { readonly pk: string; readonly sk: string },
): Promise<IngressEnvelope | undefined> => {
  try {
    const { Attributes } = await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: rowKey,
        ConditionExpression: "attribute_exists(pk)",
        ReturnValues: "ALL_OLD",
      }),
    );

    const parsed = QueuedEnvelope.safeParse(
      Attributes ? strip(Attributes).envelope : undefined,
    );

    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return undefined;
    }

    throw error;
  }
};
