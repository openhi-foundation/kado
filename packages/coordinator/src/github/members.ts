import type { LinkedComment, MemberCheck } from "../memory";
import type { GitHubApp } from "./app";

/**
 * GitHub's answer to "is this login a member (or collaborator)?". 204 is
 * yes and 404 (or a redirect, for an App that can't see private members) is
 * no. Anything else, such as a 403 for an exhausted rate limit, is not an
 * answer: it throws, so the event is retried or dead-lettered and alarms
 * instead of quietly treating a member as a stranger.
 */
export const membership = (status: number, what: string): boolean => {
  if (status === 204) return true;
  if (status === 404 || status === 302) return false;
  throw new Error(
    `GitHub answered ${status} when checking ${what}; not taking that as a no`,
  );
};

/**
 * Whether a login belongs to an owner Kado serves, for organization
 * notes: an organization's members, or a personal account's owner. Kado's
 * own accounts never count.
 */
export const memberCheck =
  (app: GitHubApp): MemberCheck =>
  async (owner, login) => {
    if (isKado(app, login)) return false;
    if (login.toLowerCase() === owner.toLowerCase()) return true;
    const installationId = await app.installationFor(owner);
    const status = await app.status(
      installationId,
      "GET",
      `/orgs/${encodeURIComponent(owner)}/members/${encodeURIComponent(login)}`,
    );
    return membership(status, `whether ${login} is a member of ${owner}`);
  };

/** Kado's App or its user account, whose activity Kado never learns from. */
export const isKado = (app: GitHubApp, login: string) =>
  login.toLowerCase() === app.botLogin.toLowerCase() ||
  login.toLowerCase() === app.accountLogin.toLowerCase();

/**
 * Who wrote, and what, at a GitHub comment link: an issue or PR comment, a
 * review comment or a review (a bare issue or PR link is not enough).
 * Undefined when it isn't such a link or can't be read (deleted, private,
 * another organization).
 */
export const authorOfLink =
  (app: GitHubApp, owner: string) =>
  async (said: string): Promise<LinkedComment | undefined> => {
    let url: URL;
    try {
      url = new URL(said);
    } catch {
      return undefined;
    }
    if (!/^(www\.)?github\.com$/i.test(url.hostname)) return undefined;
    const m = /^\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)/.exec(url.pathname);
    if (!m || m[1].toLowerCase() !== owner.toLowerCase()) return undefined;
    const [, , repo, kind, number] = m;
    const hash = url.hash;
    const base = `/repos/${owner}/${repo}`;
    let path = `${base}/issues/${number}`;
    let id: RegExpExecArray | null;
    if ((id = /^#issuecomment-(\d+)$/.exec(hash))) {
      path = `${base}/issues/comments/${id[1]}`;
    } else if (kind === "pull" && (id = /^#discussion_r(\d+)$/.exec(hash))) {
      path = `${base}/pulls/comments/${id[1]}`;
    } else if (
      kind === "pull" &&
      (id = /^#pullrequestreview-(\d+)$/.exec(hash))
    ) {
      path = `${base}/pulls/${number}/reviews/${id[1]}`;
    } else {
      // A bare issue or PR link says nothing about this statement.
      return undefined;
    }
    const installationId = await app.installationFor(owner);
    const found = await app.request<{
      user?: { login?: string } | null;
      body?: string | null;
    }>(installationId, "GET", path, undefined, repo);
    return { author: found.user?.login, body: found.body ?? undefined };
  };
