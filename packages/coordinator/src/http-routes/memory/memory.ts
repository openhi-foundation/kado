import {
  MemoryUnsupported,
  DEFAULT_MEMORY_PROVIDER,
} from "../../memory-provider";
import type { RouteRegistry } from "../registry";
import { repo, memory } from "./notes";
import { owner, parseBody } from "../request";
import { AddNoteRequest, Login, RepoName } from "@kado/protocol";
import { z } from "zod";

/** For a memory provider that doesn't exchange Open Memory Protocol objects. */
const noOmp = (operation: string): never => {
  throw new MemoryUnsupported(DEFAULT_MEMORY_PROVIDER, operation);
};

export function memoryRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.admin("GET", "/v1/admin/orgs/:owner/notes", async (req, p) => {
    const query = req.query ?? {};
    const repository = repo(query.repo);

    if (query.digest && repository) {
      return {
        instructions: await memory(options).render(
          owner(p),
          repository,
          options.members,
        ),
      };
    }

    const notes = await memory(options).list(owner(p));

    return {
      notes: repository
        ? notes.filter(
            (n) =>
              !n.repository ||
              n.repository.toLowerCase() === repository.toLowerCase(),
          )
        : notes,
    };
  });
  noteChangesRoutes(routes);
  exchangeRoutes(routes);
  noteModerationRoutes(routes);
}

function noteChangesRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.admin("POST", "/v1/admin/orgs/:owner/notes", async (req, p) =>
    memory(options).add(owner(p), parseBody(AddNoteRequest, req.body)),
  );
  routes.admin("DELETE", "/v1/admin/orgs/:owner/notes/:id", async (_req, p) => {
    await memory(options).remove(owner(p), p.id);

    return { removed: p.id };
  });
  routes.admin(
    "POST",
    "/v1/admin/orgs/:owner/notes/:id/accept",
    async (req, p) =>
      memory(options).accept(
        owner(p),
        p.id,
        parseBody(z.strictObject({ by: Login.optional() }), req.body).by ??
          "operator",
      ),
  );
}

function exchangeRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.admin(
    "GET",
    "/v1/admin/orgs/:owner/memory/export",
    async (req, p) =>
      memory(options).exportOmp?.(owner(p), {
        repository: repo(req.query?.repo),
      }) ?? noOmp("exportOmp"),
  );
  routes.admin(
    "POST",
    "/v1/admin/orgs/:owner/memory/import",
    async (req, p) =>
      memory(options).importOmp?.(owner(p), parseBody(z.unknown(), req.body)) ??
      noOmp("importOmp"),
  );
}

function noteModerationRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.admin(
    "POST",
    "/v1/admin/orgs/:owner/notes/:id/reject",
    async (_req, p) => {
      await memory(options).reject(owner(p), p.id);

      return { rejected: p.id };
    },
  );
  routes.admin(
    "POST",
    "/v1/admin/orgs/:owner/forget/:login",
    async (_req, p) => ({
      forgotten: parseBody(Login, JSON.stringify(p.login)),
      removed: await memory(options).forget(owner(p), p.login),
    }),
  );
  routes.admin(
    "POST",
    "/v1/admin/orgs/:owner/digests/:repo/revert",
    async (_req, p) => ({
      digest:
        (await memory(options).revertDigest(
          owner(p),
          parseBody(RepoName, JSON.stringify(p.repo)),
        )) ?? null,
    }),
  );
}
