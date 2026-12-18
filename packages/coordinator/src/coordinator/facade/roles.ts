import type { Skill, StoredSkill } from "@kado/protocol";
import type { KadoOrgScope } from "../../kado-orgs";
import type { OrgRoles } from "../../roles";
import type {
  OrgRoleRecord,
  OrgWorkflowsRecord,
} from "../../substrate/types/org";
import {
  getOrgRole as fetchOrgRole,
  listOrgRoles as fetchOrgRolesList,
  orgRoles as fetchOrgRoles,
  putOrgRole as saveOrgRole,
  removeOrgRole as deleteOrgRole,
} from "../domains/orgs/roles";
import {
  getOrgSkill as fetchOrgSkill,
  listOrgSkills as fetchOrgSkills,
  putOrgSkill as saveOrgSkill,
  removeOrgSkill as deleteOrgSkill,
  skillScope as fetchSkillScope,
} from "../domains/orgs/skills";
import {
  getOrgWorkflows as fetchOrgWorkflows,
  putOrgWorkflows as saveOrgWorkflows,
} from "../domains/orgs/workflows";
import type { FacadeMethods } from "./groups/receiver";

export const roleMethods = {
  orgRoles(owner: string): Promise<OrgRoles> {
    return fetchOrgRoles(this.ctx, owner);
  },

  listOrgRoles(
    owner: string,
    scope?: KadoOrgScope,
  ): Promise<Array<OrgRoleRecord>> {
    return fetchOrgRolesList(this.ctx, owner, scope);
  },

  getOrgRole(owner: string, name: string): Promise<OrgRoleRecord | undefined> {
    return fetchOrgRole(this.ctx, owner, name);
  },

  putOrgRole(
    ...[owner, name, text, updatedBy]: [
      owner: string,
      name: string,
      text: string,
      updatedBy?: string,
    ]
  ): Promise<OrgRoleRecord> {
    return saveOrgRole(this.ctx, {
      owner,
      name,
      text,
      updatedBy,
    });
  },

  removeOrgRole(owner: string, name: string): Promise<boolean> {
    return deleteOrgRole(this.ctx, owner, name);
  },

  listOrgSkills(owner: string): Promise<Array<StoredSkill>> {
    return fetchOrgSkills(this.ctx, owner);
  },

  getOrgSkill(owner: string, name: string): Promise<StoredSkill | undefined> {
    return fetchOrgSkill(this.ctx, owner, name);
  },

  skillScope(owner: string): ReturnType<typeof fetchSkillScope> {
    return fetchSkillScope(this.ctx, owner);
  },

  putOrgSkill(
    owner: string,
    skill: Omit<Skill, "updatedAt">,
  ): Promise<StoredSkill> {
    return saveOrgSkill(this.ctx, owner, skill);
  },

  removeOrgSkill(owner: string, name: string): Promise<boolean> {
    return deleteOrgSkill(this.ctx, owner, name);
  },

  getOrgWorkflows(owner: string): Promise<OrgWorkflowsRecord | undefined> {
    return fetchOrgWorkflows(this.ctx, owner);
  },

  putOrgWorkflows(
    owner: string,
    text: string,
    updatedBy?: string,
  ): Promise<OrgWorkflowsRecord | undefined> {
    return saveOrgWorkflows(this.ctx, {
      owner,
      text,
      updatedBy,
    });
  },
} satisfies FacadeMethods;
