import type { ModelSize, OrgModel, RoleDefinition } from "@kado/protocol";
import type { KadoOrgScope } from "../../kado-orgs";
import type { OrgModelsRecord } from "../../substrate/types/org";
import {
  getOrgModels as fetchOrgModels,
  roleFor as resolveRoleFor,
} from "../domains/orgs/roles";
import {
  approachForOrg,
  configFor as resolveConfigFor,
  labelPrefix as fetchLabelPrefix,
  startLabel as fetchStartLabel,
} from "../domains/orgs/config";
import { putOrgModels as saveOrgModels } from "../domains/orgs/workflows";
import type { FacadeMethods } from "./groups/receiver";

export const modelMethods = {
  getOrgModels(
    owner: string,
    scope?: KadoOrgScope,
  ): Promise<OrgModelsRecord | undefined> {
    return fetchOrgModels(this.ctx, owner, scope);
  },

  putOrgModels(
    owner: string,
    text: string,
    updatedBy?: string,
  ): Promise<OrgModelsRecord | undefined> {
    return saveOrgModels(this.ctx, { owner, text, updatedBy });
  },

  roleFor(owner: string, name: string): Promise<RoleDefinition | undefined> {
    return resolveRoleFor(this.ctx, owner, name);
  },

  configFor(
    ...[owner, role, tier, taskId]: [
      owner: string,
      role: RoleDefinition,
      tier: ModelSize | undefined,
      taskId?: string,
    ]
  ): Promise<{
    models: Array<OrgModel>;
    roleImage?: string;
    freeHeadStartMs?: number;
  }> {
    return resolveConfigFor(this.ctx, {
      owner,
      role,
      tier,
      taskId,
    });
  },

  labelPrefix(owner: string): Promise<string> {
    return fetchLabelPrefix(this.ctx, owner);
  },

  approachFor(
    owner: string,
    instructions: string,
  ): Promise<{ name: string; instructions: string } | undefined> {
    return approachForOrg(this.ctx, owner, instructions);
  },

  startLabel(owner: string): Promise<string> {
    return fetchStartLabel(this.ctx, owner);
  },
} satisfies FacadeMethods;
