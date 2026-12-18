import type { RouteRegistry } from "../registry";
import { skillLibrary } from "./library";
import { skillAccess, orgRef } from "./access";
// An organization's skill library. Anyone in the organization reads it;
// only its owner (a GitHub admin) writes. Others' libraries are closed.
// The same handlers serve the operator's /v1/admin routes.

export function skillRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const { listSkills, getSkill, putSkill, removeSkill } = skillLibrary(options);
  const authorize = skillAccess(routes);
  routes.person("GET", "/v1/me/orgs/:owner/skills", async (session, _r, p) => {
    await authorize(session, p.owner, false);

    return listSkills(p.owner);
  });
  routes.person(
    "GET",
    "/v1/me/orgs/:owner/skills/:name",
    async (session, _r, p) => {
      await authorize(session, p.owner, false);

      return getSkill(p.owner, p.name);
    },
  );
  routes.person(
    "PUT",
    "/v1/me/orgs/:owner/skills/:name",
    async (session, req, p) => {
      await authorize(session, p.owner, true);

      return putSkill(p, req.body, session.login);
    },
  );
  routes.person(
    "DELETE",
    "/v1/me/orgs/:owner/skills/:name",
    async (session, _r, p) => {
      await authorize(session, p.owner, true);

      return removeSkill(p.owner, p.name);
    },
  );
}

export function adminSkillRoutes(routes: RouteRegistry) {
  const { listSkills, getSkill, putSkill, removeSkill } = skillLibrary(
    routes.options,
  );

  routes.admin("GET", "/v1/admin/orgs/:owner/skills", async (_req, p) => {
    orgRef(p.owner);

    return listSkills(p.owner);
  });
  routes.admin("GET", "/v1/admin/orgs/:owner/skills/:name", async (_r, p) => {
    orgRef(p.owner);

    return getSkill(p.owner, p.name);
  });
  routes.admin("PUT", "/v1/admin/orgs/:owner/skills/:name", async (req, p) => {
    orgRef(p.owner);

    return putSkill(p, req.body, "admin");
  });
  routes.admin(
    "DELETE",
    "/v1/admin/orgs/:owner/skills/:name",
    async (_r, p) => {
      orgRef(p.owner);

      return removeSkill(p.owner, p.name);
    },
  );
}
