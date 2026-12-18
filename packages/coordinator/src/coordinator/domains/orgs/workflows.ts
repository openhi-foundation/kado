import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { parseOrgConfig, parseOrgWorkflows } from "../../../roles";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  OrgModelsRecord,
  OrgWorkflowsRecord,
} from "../../../substrate/types/org";
import { readOrgWorkflows } from "../../../substrate/types/readers";
import { scopeOf } from "./accounts";

export const getOrgWorkflows = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<OrgWorkflowsRecord | undefined> => {
  const scope = await scopeOf(ctx, owner);

  const Item = await ctx.kadoOrgs.getScoped(
    scope,
    key.orgWorkflows(scope.pk).sk,
  );

  return Item ? readOrgWorkflows(Item) : undefined;
};

export const putOrgWorkflows = async (
  ctx: CoordinatorContext,
  input: {
    readonly owner: string;
    readonly text: string;
    readonly updatedBy?: string;
  },
): Promise<OrgWorkflowsRecord | undefined> => {
  const scope = await scopeOf(ctx, input.owner);

  if (!input.text.trim()) {
    await ctx.kadoOrgs.removeScoped(scope, key.orgWorkflows(scope.pk).sk);

    return undefined;
  }

  const read = parseOrgWorkflows(input.text);

  if ("error" in read) {
    throw new CoordinatorError("bad_request", read.error);
  }

  const base: OrgWorkflowsRecord = {
    owner: scope.id,
    text: input.text,
    config: read.config,
    updatedAt: ctx.now().toISOString(),
  };

  const record = input.updatedBy
    ? { ...base, updatedBy: input.updatedBy }
    : base;

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.orgWorkflows(scope.pk),
        type: "org_workflows",
        ...record,
      },
    }),
  );

  return record;
};

const buildOrgModelsRecord = (args: {
  readonly owner: string;
  readonly text: string;
  readonly config: OrgModelsRecord["config"];
  readonly updatedAt: string;
  readonly updatedBy?: string;
}): OrgModelsRecord => {
  const base: OrgModelsRecord = {
    owner: args.owner,
    text: args.text,
    config: args.config,
    updatedAt: args.updatedAt,
  };

  return args.updatedBy ? { ...base, updatedBy: args.updatedBy } : base;
};

export const putOrgModels = async (
  ctx: CoordinatorContext,
  input: {
    readonly owner: string;
    readonly text: string;
    readonly updatedBy?: string;
  },
): Promise<OrgModelsRecord | undefined> => {
  const scope = await scopeOf(ctx, input.owner);

  if (!input.text.trim()) {
    await ctx.kadoOrgs.removeScoped(scope, "MODELS");
    ctx.roles.forget(scope.pk);

    return undefined;
  }

  const read = parseOrgConfig(input.text);

  if ("error" in read) {
    throw new CoordinatorError("bad_request", read.error);
  }

  const record = buildOrgModelsRecord({
    owner: scope.id,
    text: input.text,
    config: read.config,
    updatedAt: ctx.now().toISOString(),
    updatedBy: input.updatedBy,
  });

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.scoped(scope.pk, "MODELS"),
        type: "org_models",
        ...record,
      },
    }),
  );
  ctx.roles.forget(scope.pk);

  return record;
};
