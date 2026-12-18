import { sameIgnoreCase as same } from "../../substrate/utils/strings";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { Fields } from "./fields";
import { postedText } from "./fields";

/** The task's own repositories: its own and its workspace's. */
export const runRepositories = (assignment: AssignmentRecord): Array<string> =>
  [
    assignment.repository,
    ...(assignment.workspace ?? []).map((w) => w.repository),
  ].filter((r, i, all) => all.findIndex((o) => same(o, r)) === i);

/**
 * Every input field of Kado's tools that names a repository, an issue or
 * a PR, from their input schemas (assistant/action-tools.ts and
 * checkin-tools.ts). A tool acts on, links or reads each of them, so each
 * must be in the task's scope, not only the first.
 */
export const REF_FIELDS: ReadonlyArray<string> = [
  "repository",
  "item",
  "pull",
  "pr",
  "issue",
  "pull_request",
  "parent",
  "duplicate_of",
  "related",
  "add_sub_issues",
  "remove_sub_issues",
];

/** The repository a ref names: owner/repo#n, owner/repo or a GitHub link. */
const repositoryOf = (value: string): string | undefined => {
  const bare = value.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, "");
  const m = /^([\w.-]+)\/([\w.-]+)/.exec(bare);

  return m ? `${m[1]}/${m[2].replace(/\.git$/i, "")}` : undefined;
};

export const addRepository = (
  found: string[],
  repository: string | undefined,
) => {
  if (repository && !found.some((f) => same(f, repository))) {
    found.push(repository);
  }
};

const addTargets = (found: string[], value: Fields[string]) => {
  for (const ref of Array.isArray(value) ? value : [value]) {
    addRepository(found, repositoryOf(postedText.safeParse(ref).data ?? ""));
  }
};

/** Every repository an action names, in field order, without repeats. */
export const targetsOf = (input: Fields): Array<string> => {
  const found: Array<string> = [];

  for (const name of REF_FIELDS) {
    addTargets(found, input[name]);
  }

  return found;
};

/**
 * The first organization or repository an action names outside `scope`
 * other than through REF_FIELDS: list_repositories' `org`, and the
 * `repo:`, `org:`, `user:` and `owner:` qualifiers of a search query.
 */
export const outsideOrgs = (
  input: Fields,
  scope: ReadonlyArray<string>,
): string | undefined => {
  const owners = scope.map((r) => r.split("/")[0]);
  const ownerIn = (o: string) => owners.some((s) => same(s, o));
  const org = postedText.safeParse(input.org).data;

  if (org !== undefined && !ownerIn(org.trim())) {
    return org.trim();
  }

  const query = postedText.safeParse(input.query).data ?? "";

  const qualifiers = query.matchAll(
    /\b(repo|org|user|owner):("?)([^\s"]+)\2/gi,
  );

  return Array.from(qualifiers).find(([, kind, , value]) =>
    kind.toLowerCase() === "repo"
      ? !scope.some((r) => same(r, value))
      : !ownerIn(value),
  )?.[3];
};

/** The repository an action is on: the first one it names. */
export const targetOf = (input: Fields): string | undefined =>
  targetsOf(input)[0];
