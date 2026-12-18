import { sameIgnoreCase } from "../../substrate/utils/strings";
import type { RouterOptions } from "../../router";
import { CoordinatorError } from "../../errors";
import { parseBody, requireBearer } from "../request";
import { RepoName } from "@kado/protocol";
import type { RouteRegistry } from "../registry";

export const memory = (options: RouterOptions) => {
  if (!options.memory) {
    throw new CoordinatorError("not_found", "notes are not set up");
  }

  return options.memory;
};

export const repo = (value: string | undefined) =>
  value ? parseBody(RepoName, JSON.stringify(value)) : undefined;

export function notesRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.add("GET", "/v1/notes", async (req) => {
    const token = requireBearer(req);

    const assignment = await options.coordinator.authenticateNotesToken(token);

    const [org, name] = assignment.repository.split("/");

    checkNoteScope(org, name, req.query?.repo);

    return {
      status: 200,
      body: {
        owner: org,
        notes: await memory(options).lookup(
          org,
          {
            repository: name,
            subject: req.query?.subject || undefined,
          },
          options.members,
        ),
      },
    };
  });
}

function checkNoteScope(org: string, name: string, requested?: string) {
  // The token is for one repository: another's notes are not its to read.
  // `?repo` is a bare name or `<owner>/<name>`; both must be the token's.
  const [askedOwner, askedName] = requested?.includes("/")
    ? requested.split("/")
    : [undefined, requested];

  const asked = repo(askedName);

  if (!matchesNoteScope(org, askedOwner) || !matchesNoteScope(name, asked)) {
    throw new CoordinatorError(
      "forbidden",
      "this token can only read its own repository's notes",
    );
  }
}

function matchesNoteScope(expected: string, asked: string | undefined) {
  return asked === undefined || sameIgnoreCase(expected, asked);
}
