import { validateSkillName, SkillBody } from "@kado/protocol";
import { CoordinatorError } from "../../errors";
import type { StoredSkill } from "@kado/protocol";
import type { RouterOptions } from "../../router";
import { parseBody } from "../request";
import { skills } from "./access";
import { prepareSkill } from "../../skill-bundle";

const skillName = (name: string) => {
  const checked = validateSkillName(name);

  if (!checked.ok) {
    throw new CoordinatorError("bad_request", checked.reason);
  }

  return name;
};

const skillSummary = (skill: StoredSkill) => ({
  ...skill,
  source:
    skill.source.kind === "inline"
      ? {
          kind: "inline",
          files: skill.source.files.map((f) => ({
            path: f.path,
            bytes: new TextEncoder().encode(f.content).length,
          })),
        }
      : skill.source,
});

export function skillLibrary(options: RouterOptions) {
  const listSkills = async (owner: string) => ({
    owner,
    skills: (await skills(options).listOrgSkills(owner)).map(skillSummary),
  });

  const getSkill = async (owner: string, rawName: string) => {
    const skill = await skills(options).getOrgSkill(owner, skillName(rawName));

    if (!skill) {
      throw new CoordinatorError(
        "not_found",
        `${owner} has no skill ${rawName}`,
      );
    }

    return skill;
  };

  const removeSkill = async (owner: string, rawName: string) => {
    if (!(await skills(options).removeOrgSkill(owner, skillName(rawName)))) {
      throw new CoordinatorError(
        "not_found",
        `${owner} has no skill ${rawName}`,
      );
    }

    return { removed: rawName };
  };

  return { listSkills, getSkill, putSkill: putSkill(options), removeSkill };
}

const putSkill =
  (options: RouterOptions) =>
  async (
    p: Record<string, string>,
    rawBody: string | undefined,
    updatedBy: string,
  ) => {
    const { owner, name: rawName } = p;
    const name = skillName(rawName);
    const body = parseBody(SkillBody, rawBody);
    const prepared = prepareSkill(name, body);

    if (!prepared.ok) {
      throw new CoordinatorError("bad_request", prepared.reason);
    }

    const stored = await skills(options).putOrgSkill(owner, {
      ...prepared.skill,
      name,
      updatedBy,
    });

    return {
      ...stored,
      fixes: prepared.fixes,
      warnings: prepared.warnings,
    };
  };
