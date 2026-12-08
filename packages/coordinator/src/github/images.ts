import { githubDocuments, githubImages, type FoundImage } from "../attachments";
import type { GitHubApp } from "./app";

/**
 * The images on an issue or PR: its description's first, then its
 * comments', newest first. Read from the rendered bodies, so a private
 * repository's images come as signed links. Unreadable means none.
 */
export const issueImages = async (
  app: Pick<GitHubApp, "requestRendered">,
  installationId: number,
  repository: string,
  number: number,
): Promise<Array<FoundImage>> => {
  const repo = repository.split("/")[1];
  const ref = `${repository}#${number}`;
  try {
    const [issue, comments] = await Promise.all([
      app.requestRendered<{ body_html?: string }>(
        installationId,
        `/repos/${repository}/issues/${number}`,
        repo,
      ),
      app
        .requestRendered<
          Array<{ body_html?: string; user?: { login?: string } }>
        >(
          installationId,
          `/repos/${repository}/issues/${number}/comments?per_page=100`,
          repo,
        )
        .catch(() => []),
    ]);
    return [
      ...githubImages(issue.body_html, ref),
      ...githubDocuments(issue.body_html, ref),
      ...[...comments].reverse().flatMap((c) => {
        const from = `${ref}, comment by @${c.user?.login ?? "someone"}`;
        return [
          ...githubImages(c.body_html, from),
          ...githubDocuments(c.body_html, from),
        ];
      }),
    ];
  } catch {
    return [];
  }
};
