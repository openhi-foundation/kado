import type {
  effectiveConfig,
  ModelSize,
  OrgModel,
  RoleDefinition,
} from "@kado/protocol";
import {
  approachFor,
  comparisonModel,
  modelsFor,
  sizeNeeded,
} from "@kado/protocol";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { orgRoles } from "./roles";

const resolveModelList = (
  config: ReturnType<typeof effectiveConfig>,
  input: {
    readonly role: RoleDefinition;
    readonly tier: ModelSize | undefined;
    readonly taskId?: string;
  },
): Array<OrgModel> => {
  const models = modelsFor(
    input.role,
    sizeNeeded(input.role, input.tier),
    config,
  );

  const alternate = input.taskId
    ? comparisonModel(config, input.role, input.taskId)
    : undefined;

  return alternate
    ? [
        alternate,
        ...models.filter((m) => m.name !== alternate.name && m.cost !== "free"),
      ]
    : models;
};

const buildOrgConfigResult = (
  config: ReturnType<typeof effectiveConfig>,
  input: {
    readonly role: RoleDefinition;
    readonly tier: ModelSize | undefined;
    readonly taskId?: string;
  },
): {
  models: Array<OrgModel>;
  roleImage?: string;
  freeHeadStartMs?: number;
} => {
  const settings = config.settings;
  const roleImage = settings.roleImages?.[input.role.name] ?? input.role.image;
  const base = { models: resolveModelList(config, input) };
  const withImage = roleImage ? { ...base, roleImage } : base;

  return settings.freeHeadStartMinutes !== undefined
    ? {
        ...withImage,
        freeHeadStartMs: Math.round(settings.freeHeadStartMinutes * 60_000),
      }
    : withImage;
};

export const configFor = async (
  ctx: CoordinatorContext,
  input: {
    readonly owner: string;
    readonly role: RoleDefinition;
    readonly tier: ModelSize | undefined;
    readonly taskId?: string;
  },
): Promise<{
  models: Array<OrgModel>;
  roleImage?: string;
  freeHeadStartMs?: number;
}> => {
  const roles = await orgRoles(ctx, input.owner);

  return buildOrgConfigResult(roles.config, input);
};

export const labelPrefix = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<string> =>
  (await orgRoles(ctx, owner)).config.settings.labelPrefix ?? "role:";

export const approachForOrg = async (
  ctx: CoordinatorContext,
  owner: string,
  instructions: string,
): Promise<{ name: string; instructions: string } | undefined> => {
  const standard = (await orgRoles(ctx, owner)).config.settings.approach;

  const found = approachFor(instructions, standard);

  return found && { name: found.name, instructions: found.instructions };
};

export const startLabel = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<string> =>
  (await orgRoles(ctx, owner)).config.settings.startLabel ?? "kado";
