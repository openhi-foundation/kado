import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key, TABLE_KEYS } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { ProposalRecord } from "../../../substrate/types/slack";
import { readProposal } from "../../../substrate/types/slack";
import { ttlEpoch } from "../../../substrate/utils/dynamo";

export const putProposal = async (
  ctx: CoordinatorContext,
  proposal: ProposalRecord,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.proposal(proposal.id),
        type: "proposal",
        ...proposal,
        payload: JSON.stringify(proposal.payload),
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
      },
    }),
  );
};

const buildTakeProposalCondition = (only?: {
  team: string;
  channel?: string;
}) => {
  if (!only) {
    return { ConditionExpression: "attribute_exists(pk)" };
  }

  const baseNames = { "#team": "team" };
  const baseValues = { ":team": only.team };

  if (only.channel === undefined) {
    return {
      ConditionExpression: "attribute_exists(pk) AND #team = :team",
      ExpressionAttributeNames: baseNames,
      ExpressionAttributeValues: baseValues,
    };
  }

  return {
    ConditionExpression:
      "attribute_exists(pk) AND #team = :team AND #channel = :channel",
    ExpressionAttributeNames: { ...baseNames, "#channel": "channel" },
    ExpressionAttributeValues: { ...baseValues, ":channel": only.channel },
  };
};

export const takeProposal = async (
  ctx: CoordinatorContext,
  id: string,
  only?: { team: string; channel?: string },
): Promise<ProposalRecord | undefined> => {
  try {
    const { Attributes } = await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: key.proposal(id),
        ...buildTakeProposalCondition(only),
        ReturnValues: "ALL_OLD",
      }),
    );

    return Attributes ? readProposal(Attributes) : undefined;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return undefined;
    }

    throw error;
  }
};
