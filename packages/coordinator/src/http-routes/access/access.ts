import { sameIgnoreCase } from "../../substrate/utils/strings";
import { Login, KadoOrgId } from "@kado/protocol";
import { CoordinatorError } from "../../errors";
import type { RouterOptions, SkillStore } from "../../router";
import type { RouteRegistry } from "../registry";
import type { Session, OrgRole } from "../../access";

export const orgRef = (ref: string) => {
  if (!Login.safeParse(ref).success && !KadoOrgId.safeParse(ref).success) {
    throw new CoordinatorError("bad_request", `${ref} isn't an org name`);
  }
};

export const skills = (options: RouterOptions): SkillStore =>
  options.skills ?? options.coordinator;

export const skillAccess =
  (routes: RouteRegistry) =>
  async (session: Session, ref: string, write: boolean) => {
    const scope = await servedSkillScope(routes, ref);
    const standing = await skillStanding(routes, scope, session.login);

    if (standing === "none") {
      throw new CoordinatorError(
        "forbidden",
        `you aren't in ${ref}'s organization`,
      );
    }

    if (write && standing !== "admin") {
      throw new CoordinatorError(
        "forbidden",
        `only an owner of ${ref} can change its skills`,
      );
    }
  };

async function skillStanding(
  routes: RouteRegistry,
  scope: Awaited<ReturnType<SkillStore["skillScope"]>>,
  login: string,
): Promise<OrgRole> {
  if (scope.admins.some((a) => sameIgnoreCase(a, login))) {
    return "admin";
  }

  if (login.includes(":")) {
    return "none";
  }

  return githubStanding(routes, scope.githubOrgs, login);
}

async function githubStanding(
  routes: RouteRegistry,
  orgs: ReadonlyArray<string>,
  login: string,
): Promise<OrgRole> {
  let standing: OrgRole = "none";

  const check = async (org: string) => {
    if (standing === "admin") {
      return;
    }

    const role = await routes.access().roleOf(org, login);

    if (role !== "none") {
      standing = role;
    }
  };

  for (const org of orgs) {
    await check(org);
  }

  return standing;
}

async function servedSkillScope(routes: RouteRegistry, ref: string) {
  orgRef(ref);

  const scope = await skills(routes.options).skillScope(ref);

  if (!scope.seeded && !(await routes.access().installed(ref))) {
    throw new CoordinatorError(
      "forbidden",
      `Kado doesn't serve ${ref}; install the Kado App or make a Kado org first`,
    );
  }

  return scope;
}
