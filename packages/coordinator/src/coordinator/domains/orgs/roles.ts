import type {
  AssignmentKind,
  ModelSize,
  RoleDefinition,
  TaskSize,
} from "@kado/protocol";
import { parseRoleFile } from "@kado/protocol";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { CoordinatorError } from "../../../errors";
import type { KadoOrgScope } from "../../../kado-orgs";
import type { OrgFiles, OrgRoles } from "../../../roles";
import { defaultRoleName, roleError } from "../../../roles";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  OrgModelsRecord,
  OrgRoleRecord,
} from "../../../substrate/types/org";
import {
  readOrgModels,
  readOrgRole,
  readOrgRoles,
} from "../../../substrate/types/readers";
import { scopeOf } from "./accounts";

export const listOrgRoles = async (
  ctx: CoordinatorContext,
  owner: string,
  scope?: KadoOrgScope,
): Promise<Array<OrgRoleRecord>> => {
  const items = await ctx.kadoOrgs.queryScoped(
    scope ?? (await scopeOf(ctx, owner)),
    "ROLE#",
  );

  return readOrgRoles(items).toSorted((a, b) => a.name.localeCompare(b.name));
};

export const getOrgModels = async (
  ctx: CoordinatorContext,
  owner: string,
  scope?: KadoOrgScope,
): Promise<OrgModelsRecord | undefined> => {
  const Item = await ctx.kadoOrgs.getScoped(
    scope ?? (await scopeOf(ctx, owner)),
    "MODELS",
  );

  return Item ? readOrgModels(Item) : undefined;
};

export const orgFiles = async (
  ctx: CoordinatorContext,
  scope: KadoOrgScope,
): Promise<OrgFiles> => {
  const [roles, models] = await Promise.all([
    listOrgRoles(ctx, scope.id, scope),
    getOrgModels(ctx, scope.id, scope),
  ]);

  const files: OrgFiles = {
    roles: roles.map((r) => ({ name: r.name, text: r.text })),
  };

  return models ? { ...files, config: models.text } : files;
};

export const orgRoles = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<OrgRoles> => ctx.roles.rolesOf((await scopeOf(ctx, owner)).pk);

export const getOrgRole = async (
  ctx: CoordinatorContext,
  owner: string,
  name: string,
): Promise<OrgRoleRecord | undefined> => {
  const Item = await ctx.kadoOrgs.getScoped(
    await scopeOf(ctx, owner),
    `ROLE#${name}`,
  );

  return Item ? readOrgRole(Item) : undefined;
};

const parseRoleOrThrow = (name: string, text: string): RoleDefinition => {
  try {
    return parseRoleFile(name, text);
  } catch (error) {
    throw new CoordinatorError("bad_request", roleError(error));
  }
};

export const putOrgRole = async (
  ctx: CoordinatorContext,
  input: {
    readonly owner: string;
    readonly name: string;
    readonly text: string;
    readonly updatedBy?: string;
  },
): Promise<OrgRoleRecord> => {
  const role = parseRoleOrThrow(input.name, input.text);
  const scope = await scopeOf(ctx, input.owner);

  const record: OrgRoleRecord = {
    owner: scope.id,
    name: input.name,
    text: input.text,
    role,
    updatedAt: ctx.now().toISOString(),
  };

  if (input.updatedBy) {
    record.updatedBy = input.updatedBy;
  }

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.scoped(scope.pk, `ROLE#${input.name}`),
        type: "org_role",
        ...record,
      },
    }),
  );
  ctx.roles.forget(scope.pk);

  return record;
};

export const removeOrgRole = async (
  ctx: CoordinatorContext,
  owner: string,
  name: string,
): Promise<boolean> => {
  const scope = await scopeOf(ctx, owner);
  const existed = await ctx.kadoOrgs.removeScoped(scope, `ROLE#${name}`);

  ctx.roles.forget(scope.pk);

  return existed;
};

export const roleFor = async (
  ctx: CoordinatorContext,
  owner: string,
  name: string,
): Promise<RoleDefinition | undefined> => {
  const scope = await scopeOf(ctx, owner);
  const found = await ctx.roles.role(scope.pk, name);

  return found ?? ctx.baseRoles.find((r) => r.name === name);
};

export const roleOfNew = async (
  ctx: CoordinatorContext,
  repository: string,
  work: {
    readonly role?: RoleDefinition;
    readonly kind?: AssignmentKind;
    readonly tier?: ModelSize;
    readonly size?: TaskSize;
  },
): Promise<RoleDefinition | undefined> =>
  work.role?.machine
    ? work.role
    : roleFor(ctx, orgOf(repository), defaultRoleName(work));
