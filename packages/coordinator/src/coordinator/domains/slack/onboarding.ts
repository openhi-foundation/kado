import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import {
  readOnboarding,
  readOnboardings,
} from "../../../substrate/types/readers";
import type { OnboardingRecord } from "../../../substrate/types/slack";
import { getItem } from "../../../substrate/utils/dynamo";

export const putOnboarding = async (
  ctx: CoordinatorContext,
  record: Omit<OnboardingRecord, "updatedAt">,
): Promise<OnboardingRecord> => {
  const full: OnboardingRecord = {
    ...record,
    updatedAt: ctx.now().toISOString(),
  };

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: { ...key.onboarding(record.team), type: "onboarding", ...full },
    }),
  );

  return full;
};

export const listOnboardings = async (
  ctx: CoordinatorContext,
): Promise<Array<OnboardingRecord>> =>
  readOnboardings(await scanType(ctx, "onboarding"));

export const getOnboarding = (
  ctx: CoordinatorContext,
  team: string,
): Promise<OnboardingRecord | undefined> =>
  getItem(ctx, key.onboarding(team), true).then((item) =>
    item ? readOnboarding(item) : undefined,
  );
