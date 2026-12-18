import { ModelCatalog } from "@kado/protocol";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { strip } from "../../../substrate/utils/dynamo";

export const putModelCatalog = async (
  ctx: CoordinatorContext,
  catalog: ModelCatalog,
): Promise<ModelCatalog> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.modelCatalog(),
        type: "model_catalog",
        catalog,
        updatedAt: ctx.now().toISOString(),
      },
    }),
  );

  return catalog;
};

export const getModelCatalog = async (
  ctx: CoordinatorContext,
): Promise<ModelCatalog | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: key.modelCatalog() }),
  );

  if (!Item) {
    return undefined;
  }

  return ModelCatalog.parse(strip(Item).catalog);
};
