import type { Coordinator } from "../coordinator";
import { actionTools } from "./action-tools";
import { Refused, type AssistantContext, type Tool } from "./assistant";
import { checkinTools } from "./checkin-tools";
import { figmaTools } from "./figma-tools";
import { figmaWriteTools } from "./figma-write-tools";
import { sprintsOn, type AssistantGitHub } from "./github";
import { imageTools } from "./image-tools";
import type { ArtifactStore } from "../artifacts";
import type { Figma } from "../figma";
import type { FigmaWrites } from "../figma-write";
import type { GitHubFollowUps } from "../github/followups";
import type { ImageModel } from "../images";
import type { ScreenshotHost } from "../screenshots";
import type { ProposalKind, Proposals } from "./proposals";
import type { OrgMemoryProvider } from "../memory-provider";
import type { SlackAdmin } from "../slack/admin";

const str = (description: string) => ({ type: "string", description });
/** Boards go by their names; "owner/number" works too. */
const BOARD = "the board's name, as people call it (or owner/number)";
const object = (
  properties: Record<string, unknown>,
  required: Array<string> = [],
) => ({ type: "object", properties, required });

const ownerOf = (name: string) => name.split("/")[0];

/**
 * The assistant's tools. Reads see only the workspace's organizations and
 * repositories the person can read; writes are only ever proposals a person
 * confirms.
 */
export const assistantTools = (deps: {
  readonly github: AssistantGitHub;
  readonly proposals: Proposals;
  readonly coordinator: Coordinator;
  readonly admin?: SlackAdmin;
  readonly memory?: OrgMemoryProvider;
  readonly followUps?: GitHubFollowUps;
  readonly startIssue?: Parameters<typeof actionTools>[0]["startIssue"];
  readonly threadImages?: Parameters<typeof actionTools>[0]["threadImages"];
  readonly waits?: Parameters<typeof actionTools>[0]["waits"];
  readonly shelve?: Parameters<typeof actionTools>[0]["shelve"];
  /** Figma, read with organizations' tokens, when the installation has any. */
  readonly figma?: Figma;
  /** Writing to Figma for the Designer, when it can be and there's a place to keep frames' images. */
  readonly figmaWrites?: {
    readonly writes: FigmaWrites;
    readonly artifacts: ArtifactStore;
  };
  /** Text to image, for the runs allowed it, when the installation has a model. */
  readonly images?: {
    readonly model: ImageModel;
    readonly artifacts: ArtifactStore;
    readonly host?: ScreenshotHost;
  };
  readonly qa?: Parameters<typeof actionTools>[0]["qa"];
  readonly secrets?: Parameters<typeof actionTools>[0]["secrets"];
  /** A DM to a Slack person, for urgent check-in items. */
  readonly direct?: Parameters<typeof checkinTools>[0]["direct"];
}): Array<Tool> => {
  const { github, proposals, coordinator } = deps;
  const visible = (c: AssistantContext, name: string) =>
    github.visibleOwner(c.owners, ownerOf(name));
  const readable = async (c: AssistantContext, repository: string) => {
    visible(c, repository);
    // A check-in is Kado's own look at the workspace's repositories, with
    // no person whose access it borrows; it reports to the workspace.
    if (c.checkin && !c.login) return;
    if (!(await github.canRead(repository, c.login))) {
      throw new Refused(`${c.userName} can't see ${repository}`);
    }
  };
  const propose = (
    kind: ProposalKind,
    description: string,
    schema: Record<string, unknown>,
  ): Tool => ({
    spec: { name: `propose_${kind}`, description, inputSchema: schema },
    run: async (input, c) => ({
      proposed: await proposals.propose(kind, input, c),
      next: "Posted with Do it and Discard buttons. Nothing changes until a person presses Do it; don't say it's done.",
    }),
  });

  const tools: Array<Tool> = [
    {
      spec: {
        name: "list_boards",
        description:
          "The open project boards of one of the workspace's GitHub organizations, and whether Kado follows each.",
        inputSchema: object({ org: str("GitHub organization") }, ["org"]),
      },
      run: async ({ org }, c) => {
        visible(c, String(org));
        return github.listBoards(String(org));
      },
    },
    {
      spec: {
        name: "board_fields",
        description:
          "A board's fields: single-select fields with their options (columns), iteration (sprint) fields with their sprints, and other fields. Also Kado's current settings for it, if it follows the board.",
        inputSchema: object({ board: str(BOARD) }, ["board"]),
      },
      run: async ({ board }, c) => {
        visible(c, String(board));
        const project = await github.project(String(board));
        const record = (await coordinator.listBoards()).find(
          (b) => b.board.toLowerCase() === String(board).toLowerCase(),
        );
        return {
          title: project.title,
          url: project.url,
          columns: project.selects.map((s) => ({
            field: s.name,
            options: s.options.map((o) => o.name),
          })),
          sprints: project.iterations.map((i) => ({
            field: i.name,
            ...sprintsOn(i.iterations, github.todayIs),
            upcoming: i.iterations.map(
              (x) => `${x.title} (${x.startDate}, ${x.duration} days)`,
            ),
          })),
          otherFields: project.others,
          kadoSettings: record?.settings,
        };
      },
    },
    {
      spec: {
        name: "board_items",
        description:
          "Cards on a board, newest first, with their column, sprint, labels, type, assignees and state. Filter to find what needs cleaning up.",
        inputSchema: object(
          {
            board: str(BOARD),
            column: str("only cards in this column"),
            sprint: str(
              '"current", "none" for cards with no sprint, or a sprint title',
            ),
            missing: {
              type: "string",
              enum: ["labels", "type", "assignee", "sprint"],
              description: "only cards missing this",
            },
            stale_days: {
              type: "number",
              description: "only cards not updated for this many days",
            },
            state: { type: "string", enum: ["OPEN", "CLOSED"] },
            limit: {
              type: "number",
              description: "at most this many, default 40",
            },
          },
          ["board"],
        ),
      },
      run: async (input, c) => {
        const board = String(input.board);
        visible(c, board);
        let items = (await github.items(board, c.login)).filter(
          (i) => !i.archived,
        );
        const project = await github.project(board);
        if (input.column) {
          const col = String(input.column).toLowerCase();
          items = items.filter((i) =>
            Object.values(i.columns).some((v) => v.toLowerCase() === col),
          );
        }
        if (input.sprint) {
          const wanted = String(input.sprint);
          const current = project.iterations
            .map((f) => sprintsOn(f.iterations, github.todayIs).current?.id)
            .filter(Boolean);
          items = items.filter((i) =>
            wanted === "none"
              ? !i.sprint
              : wanted === "current"
                ? Boolean(i.sprint && current.includes(i.sprint.id))
                : i.sprint?.title === wanted,
          );
        }
        switch (input.missing) {
          case "labels":
            items = items.filter(
              (i) => i.kind === "Issue" && i.labels.length === 0,
            );
            break;
          case "type":
            items = items.filter((i) => i.kind === "Issue" && !i.type);
            break;
          case "assignee":
            items = items.filter(
              (i) => i.kind === "Issue" && i.assignees.length === 0,
            );
            break;
          case "sprint":
            items = items.filter((i) => !i.sprint);
            break;
        }
        if (input.stale_days) {
          const before = Date.now() - Number(input.stale_days) * 86_400_000;
          items = items.filter((i) => Date.parse(i.updatedAt) < before);
        }
        if (input.state) items = items.filter((i) => i.state === input.state);
        const limit = Math.min(Number(input.limit ?? 40), 100);
        return {
          total: items.length,
          cards: items.slice(0, limit).map(({ itemId: _id, ...rest }) => rest),
        };
      },
    },
    {
      spec: {
        name: "search_issues",
        description:
          "Search issues and PRs in the workspace's organizations with GitHub search syntax (is:open, label:bug, assignee:, in:title, and so on).",
        inputSchema: object(
          { query: str("GitHub search query, without org:") },
          ["query"],
        ),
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
        visible(c, String(org));
        const found = await github.repositories(String(org), c.login);
        const scope = c.scope?.map((r) => r.toLowerCase());
        return scope
          ? found.filter((r) => scope.includes(r.repository.toLowerCase()))
          : found;
      },
    },
    {
      spec: {
        name: "repository_facts",
        description:
          "What a repository's setup says: default branch, checks its rulesets require, check runs seen on the default branch, workflow files, labels, the organization's issue types, which contributor docs exist, and Kado's current settings for it.",
        inputSchema: object({ repository: str("owner/repo") }, ["repository"]),
      },
      run: async ({ repository }, c) => {
        await readable(c, String(repository));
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
        await readable(c, String(repository));
        const text = await github.readFile(String(repository), String(path));
        return text === undefined
          ? {
              found: false,
              note: `${repository} has no ${path} on its default branch`,
            }
          : { text };
      },
    },
    propose(
      "board_settings",
      'Propose following a board, or changing how Kado follows it. settings: { field: the column field (usually "Status"); columns: { queued?, working?, review?, stuck?, testing? } each an existing column name, testing being where Kado moves a card when its PR merges, for boards that test merged work before it\'s done; ready?: columns a card must be in before Kado starts; rules?: how cards are worked here in plain words (who or what may start from where), applied by a small model within the limits Kado always keeps; issues: { sprintField, sprint: "current"|"leave", labels: "required"|"optional", type: "required"|"optional" }; notes: what the agent should know for every issue on the board }. Only an owner of the board\'s organization can confirm.',
      object({ board: str(BOARD), settings: { type: "object" } }, [
        "board",
        "settings",
      ]),
    ),
    propose(
      "repository_settings",
      'Propose how Kado works in a repository. settings: { base?: branch PRs target; branch: template with {type},{slug},{id} (include {id}); types?: map of PR title type to branch type, "*" as fallback; checks?: "none" or { draft: [check names that run on draft PRs], ready: [checks that only run after ready] } using real check names; notes: what the agent should know, including how to test here; related?: [{ repository: "owner/repo", note: how they relate, such as which files a sync overwrites }] checked out beside it, kept as they are when left out }. It replaces the other current settings, so start from what repository_facts returns. Also when someone corrects a fact about the repository. Someone with admin or maintain confirms.',
      object({ repository: str("owner/repo"), settings: { type: "object" } }, [
        "repository",
        "settings",
      ]),
    ),
    propose(
      "channel_default",
      "Propose making a repository this channel's default, for requests that don't name one.",
      object({ repository: str("owner/repo") }, ["repository"]),
    ),
    propose(
      "issue",
      "Propose opening an issue that follows the board's rules: use only labels and issue types the repository and organization have, and the board's columns and sprint conventions.",
      object(
        {
          repository: str("owner/repo"),
          title: str("issue title"),
          body: str("issue body, Markdown"),
          labels: { type: "array", items: { type: "string" } },
          type: str("an issue type the organization has"),
          board: str("the board to add it to: its name, or owner/number"),
          column: str("column to put it in"),
          sprint: { type: "string", enum: ["current", "next", "none"] },
        },
        ["repository", "title"],
      ),
    ),
    propose(
      "card_changes",
      "Propose cleaning up cards on a board: move columns, set or clear sprints, add labels, close issues, archive cards. List every card.",
      object(
        {
          board: str(BOARD),
          changes: {
            type: "array",
            items: object(
              {
                issue: str("owner/repo#12"),
                column: str("column to move to"),
                sprint: { type: "string", enum: ["current", "next", "none"] },
                add_labels: { type: "array", items: { type: "string" } },
                close: { type: "boolean" },
                archive: { type: "boolean" },
              },
              ["issue"],
            ),
          },
        },
        ["board", "changes"],
      ),
    ),
    propose(
      "checkin_here",
      "Propose checking in on a followed board in this channel during its organization's working hours (or stopping, with enabled false). Only an owner of the board's organization can confirm.",
      object(
        {
          board: str(BOARD),
          enabled: { type: "boolean", description: "false to stop" },
        },
        ["board"],
      ),
    ),
    propose(
      "org_settings",
      'Propose an organization\'s working hours, which decide when check-ins happen and nudges go out. settings: any of { timeZone: IANA zone like "America/Los_Angeles", days: ["mon",…], start: "09:00", end: "17:00", checkinEveryHours: number }. Only an owner of the organization can confirm.',
      object(
        {
          org: str("the Kado org's id, or any of its GitHub organizations"),
          settings: { type: "object" },
        },
        ["org", "settings"],
      ),
    ),
    {
      spec: {
        name: "list_roles",
        description:
          "An organization's roles as Kado keeps them: the built-ins and the ones it set (source org), with what each needs, plus its models and their settings. Read this before proposing a role or models.",
        inputSchema: object({ org: str("GitHub organization") }, ["org"]),
      },
      run: async ({ org }, c) => {
        visible(c, String(org));
        const found = await coordinator.orgRoles(String(org));
        const own = await coordinator.getOrgModels(String(org));
        return {
          roles: found.roles.map((r) => ({
            name: r.name,
            displayName: r.displayName,
            description: r.description,
            source: r.source,
            ...(r.machine
              ? {
                  size: r.size,
                  agents: r.agents,
                  needs: r.needs,
                  ...(r.prefer ? { prefer: r.prefer } : {}),
                  ...(r.cost ? { cost: r.cost } : {}),
                  ...(r.image ? { image: r.image } : {}),
                }
              : { machine: false }),
            instructions: r.instructions,
          })),
          models: found.config.models,
          settings: found.config.settings,
          modelsSet: Boolean(own),
          ...(own ? { modelsText: own.text } : {}),
          ...(found.errors.length ? { errors: found.errors } : {}),
        };
      },
    },
    propose(
      "role_settings",
      "Propose setting one of an organization's roles, or removing one (remove: true). text is the role as markdown: frontmatter between --- lines with description (one line the router reads to pick it, required), size (tiny, small, medium, large or huge, required), and optionally title, prefer: free, cost: free|paid, agents: [local, claude, codex], needs: [browser, figma] or none for no machine, image (a container image with its tooling); then the body, the instructions added to the agent's prompt for every task in the role. A role named after a built-in (pm, jr-engineer, sr-engineer, reviewer, qa) replaces it. Only an owner of the organization can confirm.",
      object(
        {
          org: str("the GitHub organization"),
          name: str(
            "the role's name: lowercase letters, digits and dashes, like designer",
          ),
          text: str("the role's markdown, frontmatter and body"),
          remove: {
            type: "boolean",
            description: "true to remove the organization's role",
          },
        },
        ["org", "name"],
      ),
    ),
    propose(
      "figma_write",
      "Propose letting the Designer write to an organization's Figma: the files (keys from figma.com/design/<key>) and projects (ids) it may write in, and mode add (new pages and frames only, the default) or edit (may also update frames Kado made itself, never ones people made; off unless asked). remove: true stops writes. Needs the organization's Figma connection first (`kado org figma`). Only an owner of the organization can confirm.",
      object(
        {
          org: str("the Kado org's id, or any of its GitHub organizations"),
          files: { type: "array", items: { type: "string" } },
          projects: { type: "array", items: { type: "string" } },
          mode: str("add or edit"),
          remove: { type: "boolean" },
        },
        ["org"],
      ),
    ),
    propose(
      "org_models",
      "Propose an organization's models and their settings, as YAML with models: a list of { name, size: tiny|small|medium|large|huge, cost: free|paid, agent: local|claude|codex|opencode, provider?, model?: the model id, baseUrl?: a local server's OpenAI-compatible URL } and settings: { labelPrefix: \"role:\", startLabel: \"kado\" (a label that hands an issue to Kado), approach: goal-driven|none (the development approach cards use; goal-driven unless it says), defaults: { small: <model name>, medium: … }, freeHeadStartMinutes, roleImages: { <role>: <image> } }. It replaces what's set, so include everything to keep; empty text clears it for Kado's built-ins. Only an owner of the organization can confirm.",
      object(
        {
          org: str("the GitHub organization"),
          text: str("the whole YAML"),
        },
        ["org", "text"],
      ),
    ),
    propose(
      "move_account",
      "Propose following an account's repositories to another account they moved to, such as a person's repositories into their new organization. Kado checks on GitHub which repositories moved, carries their settings, PRs and unfinished work over, links the new account to this workspace, and once nothing is left on the old one, moves its machines, working hours and notes and unlinks it. Kado must be installed on the new account first. Confirmed by someone who owns both.",
      object(
        {
          from: str("the account the repositories were on"),
          to: str("the organization or account they moved to"),
        },
        ["from", "to"],
      ),
    ),
    propose(
      "sprint_rollover",
      "Propose moving every open card in the running sprint to the next sprint.",
      object({ board: str(BOARD) }, ["board"]),
    ),
    {
      spec: {
        name: "remember",
        description:
          "Save a short note for this channel when someone asks you to remember something, or gives context to keep (which repositories the channel is about, what names mean, how the team works). Every later conversation in this channel sees it. One fact per note, in plain words.",
        inputSchema: object({ text: str("the note, a sentence or two") }, [
          "text",
        ]),
      },
      run: async ({ text }, c) => {
        const note = await coordinator
          .addChannelNote(
            c.team,
            c.channel,
            String(text ?? ""),
            c.login ?? c.userName,
          )
          .catch((error: Error) => {
            throw new Refused(error.message);
          });
        return {
          saved: note,
          next: "Tell them what you saved, in their words.",
        };
      },
    },
    {
      spec: {
        name: "forget",
        description:
          "Remove one of this channel's notes, by its id from the notes in your instructions, when someone says it's wrong or out of date.",
        inputSchema: object({ id: str("the note's id, like cn_1a2b3c4d") }, [
          "id",
        ]),
      },
      run: async ({ id }, c) =>
        (await coordinator.removeChannelNote(c.team, c.channel, String(id)))
          ? { forgotten: String(id) }
          : { forgotten: false, next: "No note has that id; say so." },
    },
    {
      spec: {
        name: "ask_kado_team",
        description:
          "Pass a request to the Kado team: access, machines for an organization, a problem you can't solve, or anything the person wants a human for.",
        inputSchema: object(
          { message: str("what they need, in a sentence or two") },
          ["message"],
        ),
      },
      run: async ({ message }, c) => {
        const told = await deps.admin?.notify(
          `*${c.userName}*${c.login ? ` (GitHub ${c.login})` : ""} in *${c.workspaceName ?? c.team}*: ${String(message)}`,
          { team: c.team, channel: c.channel, threadTs: c.threadTs },
        );
        return told
          ? {
              told: true,
              next: "Tell them the Kado team will reply in this thread.",
            }
          : {
              told: false,
              next: "The Kado team couldn't be reached; say so.",
            };
      },
    },
    {
      spec: {
        name: "slack_mentions",
        description:
          "How to mention people in Slack, by GitHub login. Use the mention it returns, like <@U123>, whenever you name someone in Slack. Logins with no mention aren't linked to anyone in this workspace yet.",
        inputSchema: object(
          {
            logins: {
              type: "array",
              items: { type: "string" },
              description: "GitHub logins",
            },
          },
          ["logins"],
        ),
      },
      run: async (input, c) => {
        const logins = ((input.logins as Array<unknown> | undefined) ?? [])
          .map((l) => String(l).replace(/^@/, "").trim())
          .filter(Boolean)
          .slice(0, 50);
        const found = await coordinator.slackMentions(c.team, logins);
        return {
          people: logins.map((login) => {
            const m = found.get(login.toLowerCase());
            return m
              ? { login, mention: `<@${m.user}>` }
              : { login, mention: null };
          }),
          ...(logins.some((l) => !found.has(l.toLowerCase()))
            ? {
                next: "Name anyone without a mention by their GitHub login in plain text, and ask who they are in Slack. When someone tells you, save it with link_person.",
              }
            : {}),
        };
      },
    },
    {
      spec: {
        name: "link_person",
        description:
          'Save who a GitHub login is in this Slack workspace, when someone tells you ("unkaren is @Karen"), so you can mention them. It\'s only for mentions; it grants nothing.',
        inputSchema: object(
          {
            login: str("their GitHub login"),
            slack: str(
              "their Slack mention as it appears in the message, like <@U123>",
            ),
          },
          ["login", "slack"],
        ),
      },
      run: async (input, c) => {
        if (c.checkin || !c.login) {
          throw new Refused(
            "only a signed-in person can tell you who someone is",
          );
        }
        const login = String(input.login).replace(/^@/, "").trim();
        if (!/^[\w-]+$/.test(login)) {
          throw new Refused(`${login} isn't a GitHub login`);
        }
        const match = /^<?@?([UW][A-Z0-9]+)(\|[^>]*)?>?$/.exec(
          String(input.slack).trim(),
        );
        if (!match) {
          throw new Refused(
            "use their Slack mention from the message, like <@U123>; if they didn't @-mention the person, ask them to",
          );
        }
        const known = (await coordinator.slackMentions(c.team, [login])).get(
          login.toLowerCase(),
        );
        if (known?.how === "signed_in" && known.user !== match[1]) {
          throw new Refused(
            `${login} signed in to Kado as <@${known.user}>, so that's who they are`,
          );
        }
        await coordinator.putSlackMention(c.team, login, match[1], c.user);
        return { linked: { login, mention: `<@${match[1]}>` } };
      },
    },
    ...checkinTools({
      github,
      coordinator,
      memory: deps.memory,
      direct: deps.direct,
    }),
    ...actionTools({
      github,
      proposals,
      coordinator,
      followUps: deps.followUps,
      ...(deps.startIssue ? { startIssue: deps.startIssue } : {}),
      ...(deps.threadImages ? { threadImages: deps.threadImages } : {}),
      ...(deps.waits ? { waits: deps.waits } : {}),
      ...(deps.shelve ? { shelve: deps.shelve } : {}),
      ...(deps.qa ? { qa: deps.qa } : {}),
      ...(deps.secrets ? { secrets: deps.secrets } : {}),
    }),
    ...(deps.figma ? figmaTools(deps.figma) : []),
    ...(deps.figma && deps.figmaWrites
      ? figmaWriteTools({ figma: deps.figma, ...deps.figmaWrites, coordinator })
      : []),
    ...(deps.images ? imageTools({ ...deps.images, coordinator }) : []),
  ];
  // People call boards by name: turn it into the board before any tool runs.
  return tools.map((tool) => ({
    ...tool,
    run: async (input, c) =>
      tool.run(
        typeof input.board === "string"
          ? {
              ...input,
              board: await github.resolveBoard(input.board, c.owners),
            }
          : input,
        c,
      ),
  }));
};
