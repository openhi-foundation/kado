import type { PullRequestRecord } from "../coordinator";
import type { SuggestedReviewer } from "../memory";
import type { OrgMemoryProvider } from "../memory-provider";
import { GitHubError, type GitHubApp } from "./app";
import { isKado } from "./members";

/** Most people Kado asks to review one PR. */
const MAX_REVIEWERS = 2;

/**
 * Ask the right people to review Kado's PR once it's ready: whoever the
 * agent that wrote it named, with its reason, or else the repository's
 * usual reviewers from Kado's notes. Only people who can approve it, never
 * Kado or the PR's author. Leaves the PR alone when anyone was already asked
 * or has reviewed, as CODEOWNERS does by itself. Returns the logins asked
 * and a line saying who and why, or undefined when nobody was.
 */
export const requestReviewers = async (args: {
  readonly app: GitHubApp;
  readonly memory?: OrgMemoryProvider;
  readonly record: PullRequestRecord;
  readonly installationId: number;
  /** Sign-off holders named on the workflow's Reviewer lane, tried first. */
  readonly preferred?: ReadonlyArray<string>;
  readonly log?: (entry: Record<string, unknown>) => void;
}): Promise<{ logins: Array<string>; line?: string }> => {
  const { app, record, installationId } = args;
  const [owner, repo] = record.repository.split("/");
  const path = `/repos/${record.repository}/pulls/${record.number}`;
  const get = <T>(p: string) =>
    app.request<T>(installationId, "GET", p, undefined, repo);
  const pr = await get<{
    user?: { login: string };
    requested_reviewers?: Array<{ login: string; type?: string }>;
    requested_teams?: Array<{ slug: string }>;
  }>(path);
  // Automated reviewers (Bugbot, Copilot) review drafts as soon as they
  // open: they're no person looking, so they don't count.
  const person = (user?: { login: string; type?: string }) =>
    Boolean(user) &&
    user!.type !== "Bot" &&
    !user!.login.endsWith("[bot]") &&
    !isKado(app, user!.login);
  if (pr.requested_reviewers?.some(person) || pr.requested_teams?.length) {
    return { logins: [] };
  }
  const reviews = await get<Array<{ user?: { login: string; type?: string } }>>(
    `${path}/reviews?per_page=100`,
  );
  if (reviews.some((r) => person(r.user))) return { logins: [] };

  const author = pr.user?.login.toLowerCase();
  const canReview = async (login: string) => {
    if (isKado(app, login) || login.toLowerCase() === author) return false;
    try {
      const { permission } = await get<{ permission: string }>(
        `/repos/${record.repository}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return ["write", "maintain", "admin"].includes(permission);
    } catch {
      return false;
    }
  };

  // A team GitHub will ask: one that can write to this repository. Any
  // other (no access, no such team, teams the App can't list) gets a 422.
  let writers: Promise<Set<string>> | undefined;
  const teamCanReview = async (slug: string) => {
    writers ??= get<Array<{ slug: string; permission?: string }>>(
      `/repos/${record.repository}/teams?per_page=100`,
    )
      .then(
        (teams) =>
          new Set(
            teams
              .filter((t) =>
                ["push", "maintain", "admin"].includes(t.permission ?? ""),
              )
              .map((t) => t.slug.toLowerCase()),
          ),
      )
      .catch(() => new Set<string>());
    return (await writers).has(slug.toLowerCase());
  };

  // The workflow's sign-off holders first, then the agent's picks; a team as "org/team" from this organization.
  const people: Array<SuggestedReviewer> = [];
  const teams: Array<SuggestedReviewer> = [];
  const seen = new Set<string>();
  const picks: Array<SuggestedReviewer> = [
    ...(args.preferred ?? [])
      .map((login) => login.trim().replace(/^@/, ""))
      .filter(Boolean)
      .map((login) => ({
        login,
        why: "workflow reviewer",
      })),
    ...(record.reviewers ?? []),
  ];
  for (const pick of picks) {
    if (people.length + teams.length >= MAX_REVIEWERS) break;
    const key = pick.login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const [org, team] = pick.login.split("/");
    if (team) {
      if (
        org.toLowerCase() === owner.toLowerCase() &&
        (await teamCanReview(team))
      ) {
        teams.push({ login: team, why: pick.why });
      }
    } else if (await canReview(pick.login)) {
      people.push(pick);
    }
  }
  // Nobody usable: the one who reviews this repository most, from the notes.
  if (!people.length && !teams.length && args.memory) {
    // Memory read from a nest can be unavailable here; then there's no usual one.
    const notes = await args.memory.list(owner).catch(() => []);
    const usual = notes
      .filter(
        (n) =>
          n.kind === "person" &&
          n.role === "reviewer" &&
          n.status === "active" &&
          (!n.repository || n.repository.toLowerCase() === repo.toLowerCase()),
      )
      .sort(
        (a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt),
      );
    for (const note of usual) {
      if (await canReview(note.subject)) {
        people.push({
          login: note.subject,
          why: `they review ${repo} most often`,
        });
        break;
      }
    }
  }
  if (!people.length && !teams.length) return { logins: [] };

  try {
    await app.request(
      installationId,
      "POST",
      `${path}/requested_reviewers`,
      {
        reviewers: people.map((p) => p.login),
        ...(teams.length ? { team_reviewers: teams.map((t) => t.login) } : {}),
      },
      repo,
    );
  } catch (error) {
    // GitHub refuses someone it won't ask (a team this PR can't use, say):
    // the PR still goes on; people can ask for reviews themselves.
    if (!(error instanceof GitHubError && error.status === 422)) throw error;
    args.log?.({
      msg: "kado.review_request_refused",
      repository: record.repository,
      number: record.number,
      error: error.message,
    });
    return { logins: [] };
  }
  const asked = [
    ...people.map((p) => ({ name: `@${p.login}`, why: p.why })),
    ...teams.map((t) => ({ name: `@${owner}/${t.login}`, why: t.why })),
  ];
  return {
    logins: asked.map((a) => a.name.slice(1)),
    line: `Asked ${asked
      .map((a) => (a.why ? `${a.name} (${a.why.replace(/\.$/, "")})` : a.name))
      .join(" and ")} to review.`,
  };
};
