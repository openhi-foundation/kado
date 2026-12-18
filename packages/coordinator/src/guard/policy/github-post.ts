import type { HeldRecord } from "../../substrate/types/guard";
import { postedText, textParts } from "./fields";
import type { Fields } from "./fields";

/** The text of a GitHub post that people read: title, body, review comments. */
export const proseOf = (body: Fields): string =>
  textParts([
    body.title,
    body.body,
    ...(Array.isArray(body.comments)
      ? body.comments.map((comment: Fields | undefined) => comment?.body)
      : []),
  ]).join("\n");

const issueWhat = (method: string, path: string) =>
  path.endsWith("/issues") && method === "POST" ? "new issue" : "issue";

/** What a GitHub post is, for the notice. */
export const githubWhat = (method: string, path: string): string =>
  /\/reviews(\/|$)/.test(path)
    ? "review"
    : /\/comments(\/|$)/.test(path)
      ? "comment"
      : /\/pulls(\/\d+)?$/.test(path)
        ? "pull request description"
        : issueWhat(method, path);

export const noticeBody = (fields: Fields, notice: string, title: string) => {
  const { comments: _comments, ...rest } = fields;

  if (postedText.safeParse(fields.title).data !== undefined) {
    rest.title = title;
  }

  rest.body = notice;

  if (Array.isArray(fields.comments)) {
    rest.comments = [];
  }

  return rest;
};

export const githubRepositoryFromPath = (path: string) => {
  const repo = /^\/repos\/([^/]+)\/([^/]+)/.exec(path);

  return repo ? `${repo[1]}/${repo[2]}` : undefined;
};

const responseNumber = (response: Fields | undefined) =>
  Number(response?.number ?? Number.NaN);

/** Where a GitHub post lives, from its path and what GitHub answered. */
export const githubWhereOf = (
  installationId: number,
  path: string,
  response: Fields | undefined,
): HeldRecord["where"] => {
  const m = /^\/repos\/([^/]+)\/([^/]+)\/(?:issues|pulls)\/(\d+)/.exec(path);
  const repository = githubRepositoryFromPath(path);
  const number = m ? Number(m[3]) : responseNumber(response);

  if (!repository || Number.isNaN(number)) {
    return undefined;
  }

  return { kind: "github", installationId, repository, number };
};

/**
 * How a held GitHub post is sent once allowed: a new post becomes an edit
 * of the notice (its `url`), an edit is sent again, and a review, which
 * can't be edited into another, is posted again.
 */
export const githubResend = (
  ...[method, path, response, apiUrl]: [
    method: string,
    path: string,
    response: Fields | undefined,
    apiUrl: string,
  ]
) => {
  const url = postedText.safeParse(response?.url).data;

  if (method === "POST" && url && !/\/reviews(\/|$)/.test(path)) {
    return { method: "PATCH", path: url.replace(apiUrl, "") };
  }

  return { method, path };
};
