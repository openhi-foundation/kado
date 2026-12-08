/**
 * Which repository a `gh` command reads, as owner/name, so an agent's `gh`
 * asks for a token to that repository: `-R owner/repo`, a github.com link,
 * an API path such as `repos/owner/repo/...`, or an `owner/repo#n`
 * reference. Undefined when the arguments name no repository.
 */
export const ghRepository = (
  args: ReadonlyArray<string>,
): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const flag = /^(?:-R|--repo)(?:=(.+))?$/.exec(arg);
    if (flag) {
      const value = flag[1] ?? args[i + 1];
      const repo = value ? repoOf(value) : undefined;
      if (repo) return repo;
      continue;
    }
    const link = /github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?]|$)/.exec(
      arg,
    );
    if (link) return link[1];
    const path = /^\/?repos\/([\w.-]+\/[\w.-]+)(?:\/|$|\?)/.exec(arg);
    if (path) return path[1];
    const ref = /^([\w.-]+\/[\w.-]+)#\d+$/.exec(arg);
    if (ref) return ref[1];
  }
  return undefined;
};

/**
 * Which organization a `gh` command reads: its repository's owner, or an
 * API path such as `orgs/owner/...`. Undefined when the arguments don't
 * say; then it's the current repository's, or the task's.
 */
export const ghOwner = (args: ReadonlyArray<string>): string | undefined => {
  const repo = ghRepository(args);
  if (repo) return repo.split("/")[0];
  for (const arg of args) {
    const path = /^\/?(?:orgs|users)\/([\w.-]+)(?:\/|$)/.exec(arg);
    if (path) return path[1];
  }
  return undefined;
};

/** The owner/name of a git remote URL, as `git remote get-url` prints it. */
export const remoteRepository = (url: string): string | undefined =>
  /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];

/** The owner of a git remote URL. */
export const remoteOwner = (url: string): string | undefined =>
  remoteRepository(url)?.split("/")[0];

const repoOf = (value: string): string | undefined =>
  remoteRepository(value) ?? /^([\w.-]+\/[\w.-]+)$/.exec(value)?.[1];
