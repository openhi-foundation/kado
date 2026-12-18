import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str } from "../checkin-actions/input";
import { visible } from "./access";
import { textValue } from "../../text";
import { Refused } from "../assistant";
import type { AssistantContext } from "../assistant";

const readable = async (
  github: AssistantDeps["github"],
  c: AssistantContext,
  repository: string,
) => {
  visible(github, c, repository);

  // A check-in is Kado's own look at the workspace's repositories, with
  // no person whose access it borrows; it reports to the workspace.
  if (c.checkin && !c.login) {
    return;
  }

  if (!(await github.canRead(repository, c.login))) {
    throw new Refused(`${c.userName} can't see ${repository}`);
  }
};

export const repositoryTools = ({ github }: AssistantDeps): Array<Tool> => [
  {
    spec: {
      name: "search_issues",
      description:
        "Search issues and PRs in the workspace's organizations with GitHub search syntax (is:open, label:bug, assignee:, in:title, and so on).",
      inputSchema: object({ query: str("GitHub search query, without org:") }, [
        "query",
      ]),
    },
    run: async ({ query }, c) =>
      github.searchIssues(String(query), c.owners, c.login, c.scope),
  },
  {
    spec: {
      name: "list_repositories",
      description:
        "Repositories Kado can work on in one of the workspace's organizations, most recently pushed first.",
      inputSchema: object({ org: str("GitHub organization") }, ["org"]),
    },
    run: async ({ org }, c) => {
      visible(github, c, String(org));
      const found = await github.repositories(String(org), c.login);
      const scope = c.scope?.map((r) => r.toLowerCase());

      return scope
        ? found.filter((r) => scope.includes(r.repository.toLowerCase()))
        : found;
    },
  },
];

export const repositoryReads = ({ github }: AssistantDeps): Array<Tool> => [
  {
    spec: {
      name: "repository_facts",
      description:
        "What a repository's setup says: default branch, checks its rulesets require, check runs seen on the default branch, workflow files, labels, the organization's issue types, which contributor docs exist, and Kado's current settings for it.",
      inputSchema: object({ repository: str("owner/repo") }, ["repository"]),
    },
    run: async ({ repository }, c) => {
      await readable(github, c, String(repository));

      return github.repositoryFacts(String(repository));
    },
  },
  {
    spec: {
      name: "read_file",
      description:
        "Read a file from a repository's default branch, such as a workflow or CONTRIBUTING.md (at most 20 KB).",
      inputSchema: object(
        {
          repository: str("owner/repo"),
          path: str("path in the repository"),
        },
        ["repository", "path"],
      ),
    },
    run: async ({ repository, path }, c) => {
      await readable(github, c, String(repository));
      const text = await github.readFile(String(repository), String(path));

      return text === undefined
        ? {
            found: false,
            note: `${textValue.parse(repository)} has no ${textValue.parse(path)} on its default branch`,
          }
        : { text };
    },
  },
];
