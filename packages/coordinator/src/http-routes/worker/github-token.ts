import type { HttpRequest } from "../../router";
import { z } from "zod";
import { sameIgnoreCase } from "../../substrate/utils/strings";
import type { RouteRegistry } from "../registry";
import { requireBearer, parseBody } from "../request";
import { CoordinatorError } from "../../errors";
import { Login } from "@kado/protocol";

/** A repository with its owner, as an agent's `gh` names it. */
const FullRepoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, "a repository as owner/name");

/**
 * The repositories a run may read on GitHub: its task's, then the rest of
 * its workspace, each once.
 */
export const runRepositories = (assignment: {
  readonly repository: string;
  readonly workspace?: ReadonlyArray<{ readonly repository: string }>;
}): Array<string> =>
  [
    assignment.repository,
    ...(assignment.workspace ?? []).map((w) => w.repository),
  ].filter((r, i, all) => all.findIndex((o) => sameIgnoreCase(o, r)) === i);

export function githubTokenRoutes(routes: RouteRegistry) {
  const { options } = routes;
  // An agent's `gh`: a read-only token for the repositories of its run
  // (the task's and the rest of its workspace, which includes the
  // repository's related ones), while the lease lasts. Any other
  // repository or organization is refused here, whatever the wrapper
  // on the worker asked for.
  routes.add("GET", "/v1/github/token", async (req) => {
    const token = requireBearer(req);

    const assignment = await options.coordinator.authenticateNotesToken(token);

    const { asked, names } = selectRepositories(assignment, req.query ?? {});
    const read = await options.checkout?.readToken?.(asked, names);

    if (!read) {
      throw new CoordinatorError(
        "not_found",
        `Kado can't read ${asked} on GitHub`,
      );
    }

    return {
      status: 200,
      body: {
        owner: asked,
        repositories: names.map((n) => `${asked}/${n}`),
        ...read,
      },
    };
  });
}

function selectRepositories(
  assignment: Parameters<typeof runRepositories>[0],
  query: NonNullable<HttpRequest["query"]>,
) {
  const allowed = runRepositories(assignment);

  const refuse = (what: string) =>
    new CoordinatorError(
      "forbidden",
      `this run reads ${allowed.join(", ")} on GitHub, not ${what}`,
    );

  const named = query.repo
    ? parseBody(FullRepoName, JSON.stringify(query.repo))
    : undefined;

  if (named && !allowed.some((r) => sameIgnoreCase(r, named))) {
    throw refuse(named);
  }

  const asked = requestedOwner(named, query.owner, assignment.repository);

  const names = allowed
    .filter((r) => sameIgnoreCase(r.split("/")[0], asked))
    .map((r) => r.split("/")[1]);

  if (!names.length) {
    throw refuse(asked);
  }

  return { asked, names };
}

function requestedOwner(
  named: string | undefined,
  login: string | undefined,
  repository: string,
) {
  return named
    ? named.split("/")[0]
    : login
      ? parseBody(Login, JSON.stringify(login))
      : repository.split("/")[0];
}
