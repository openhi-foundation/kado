import { PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  Skill,
  SKILL_TOTAL_BYTES_MAX,
  SKILLS_PER_ORG_MAX,
  skillBytes,
  StoredSkill,
  validateSkillName,
} from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import { key, storedRecord, storedRecords } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scopeOf } from "./accounts";

const readSkill = storedRecord(StoredSkill, "org skill");

const readSkills = storedRecords(StoredSkill, "org skill");

export const listOrgSkills = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<Array<StoredSkill>> => {
  const items = await ctx.kadoOrgs.queryScoped(
    await scopeOf(ctx, owner),
    "SKILL#",
  );

  return readSkills(items).toSorted((a, b) => a.name.localeCompare(b.name));
};

export const getOrgSkill = async (
  ctx: CoordinatorContext,
  owner: string,
  name: string,
): Promise<StoredSkill | undefined> => {
  const Item = await ctx.kadoOrgs.getScoped(
    await scopeOf(ctx, owner),
    `SKILL#${name}`,
  );

  return Item ? readSkill(Item) : undefined;
};

/** Who may change an organization's skills, and which GitHub organizations are in it. */
export const skillScope = async (ctx: CoordinatorContext, owner: string) => {
  const scope = await scopeOf(ctx, owner);

  return {
    admins: scope.admins,
    githubOrgs: scope.githubOrgs,
    seeded: scope.seeded,
  };
};

const parseSkillRecord = (
  ctx: CoordinatorContext,
  skill: Omit<Skill, "updatedAt">,
): StoredSkill => {
  const checked = validateSkillName(skill.name);

  if (!checked.ok) {
    throw new CoordinatorError("bad_request", checked.reason);
  }

  const parsed = Skill.safeParse({
    ...skill,
    updatedAt: ctx.now().toISOString(),
  });

  if (!parsed.success) {
    throw new CoordinatorError(
      "bad_request",
      parsed.error.issues.map((i) => i.message).join("; "),
    );
  }

  const bytes = skillBytes(parsed.data);

  if (bytes > SKILL_TOTAL_BYTES_MAX) {
    throw new CoordinatorError(
      "bad_request",
      `the skill is ${bytes} bytes; the most allowed is ${SKILL_TOTAL_BYTES_MAX}`,
    );
  }

  return parsed.data;
};

export const putOrgSkill = async (
  ctx: CoordinatorContext,
  owner: string,
  skill: Omit<Skill, "updatedAt">,
): Promise<StoredSkill> => {
  const record = parseSkillRecord(ctx, skill);
  const scope = await scopeOf(ctx, owner);
  const sk = `SKILL#${skill.name}`;
  // Not atomic with the put below: concurrent puts of new names can
  // overshoot the cap slightly. Keys only, so a put reads no bundles.
  const existing = await ctx.kadoOrgs.queryScopedKeys(scope, "SKILL#");

  if (existing.length >= SKILLS_PER_ORG_MAX && !existing.includes(sk)) {
    throw new CoordinatorError(
      "bad_request",
      `${owner} already has ${SKILLS_PER_ORG_MAX} skills; remove one first`,
    );
  }

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.scoped(scope.pk, sk),
        type: "org_skill",
        ...record,
      },
    }),
  );

  return record;
};

export const removeOrgSkill = async (
  ctx: CoordinatorContext,
  owner: string,
  name: string,
): Promise<boolean> =>
  ctx.kadoOrgs.removeScoped(await scopeOf(ctx, owner), `SKILL#${name}`);
