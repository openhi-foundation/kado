import {
  BoardName,
  BoardSettings,
  builtInRole,
  FigmaFileKey,
  FigmaProjectId,
  FigmaWriteScope,
  MAX_ORG_CONFIG_TEXT,
  MAX_ROLE_TEXT,
  OrgSettings,
  parseRoleFile,
  RepositoryName,
  RepositorySettings,
  RoleName,
  type OrgConfig,
  WorkflowInputs,
} from "@kado/protocol";
import { z } from "zod";
import {
  boardName,
  type BoardRecord,
  type Coordinator,
  type ProposalRecord,
} from "../coordinator";
import type { GitHubBoards } from "../github/boards";
import { newId } from "../ids";
import {
  carryOutLaunch,
  planLaunch,
  scheduleProblem,
  slackSafe,
  MAX_INPUTS,
  type GraphflowRuntime,
  type LaunchRequest,
} from "../workflows/graphflow";
import type { McpTools } from "../mcp-connector";
import { parseOrgConfig, roleError } from "../roles";
import { Refused, type AssistantContext } from "./assistant";
import { parseRef, sprintsOn, type AssistantGitHub } from "./github";
import { textValue } from "../text";
import { boardOwner, orgOf } from "../substrate/utils/strings";

/** The buttons under a proposal. */
export const DO_IT = "kado_do";
export const DISCARD = "kado_discard";

const Sprint = z.enum(["current", "next", "none"]);
const IssueRef = z.string().regex(/^[\w.-]+\/[\w.-]+#\d+$/, "owner/repo#12");

export const PROPOSALS = {
  board_settings: z.object({ board: BoardName, settings: BoardSettings }),
  repository_settings: z.object({
    repository: RepositoryName,
    settings: RepositorySettings,
  }),
  channel_default: z.object({ repository: RepositoryName }),
  issue: z.object({
    repository: RepositoryName,
    title: z.string().min(1).max(250),
    body: z.string().max(20_000).default(""),
    labels: z.array(z.string()).max(10).default([]),
    type: z.string().optional(),
    assignees: z.array(z.string()).max(10).default([]),
    /** Issues or PRs this one follows from; each gets a link back. */
    related: z.array(IssueRef).max(10).default([]),
    board: BoardName.optional(),
    column: z.string().optional(),
    sprint: Sprint.optional(),
    /** False to open an issue assigned to Kado without starting it. */
    start: z.boolean().optional(),
  }),
  card_changes: z.object({
    board: BoardName,
    changes: z
      .array(
        z.object({
          issue: IssueRef,
          column: z.string().optional(),
          sprint: Sprint.optional(),
          add_labels: z.array(z.string()).max(10).optional(),
          remove_labels: z.array(z.string()).max(10).optional(),
          add_assignees: z.array(z.string()).max(10).optional(),
          remove_assignees: z.array(z.string()).max(10).optional(),
          close: z.boolean().optional(),
          archive: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(50),
  }),
  sprint_rollover: z.object({ board: BoardName }),
  /** Check in on a followed board here, or stop. */
  checkin_here: z.object({
    board: BoardName,
    enabled: z.boolean().default(true),
  }),
  /** An organization's working hours; anything left out stays. */
  org_settings: z.object({
    org: z.string().regex(/^[\w.-]+$/),
    settings: z
      .object({
        timeZone: z.string().optional(),
        days: z.array(z.string()).optional(),
        start: z.string().optional(),
        end: z.string().optional(),
        checkinEveryHours: z.number().optional(),
      })
      .strict(),
  }),
  /**
   * One of an organization's roles: its markdown (frontmatter and the
   * prompt body), or removed to bring back the built-in of its name.
   */
  role_settings: z.object({
    org: z.string().regex(/^[\w.-]+$/),
    name: RoleName,
    text: z.string().min(1).max(MAX_ROLE_TEXT).optional(),
    remove: z.boolean().optional(),
  }),
  /** Where the Designer may write in an org's Figma; remove stops writes. */
  figma_write: z.object({
    org: z.string().regex(/^[\w.-]+$/),
    files: z.array(FigmaFileKey).max(50).default([]),
    projects: z.array(FigmaProjectId).max(20).default([]),
    mode: z.enum(["add", "edit"]).default("add"),
    remove: z.boolean().optional(),
  }),
  /**
   * A write on an org's MCP connector. Proposed by an agent turn, run by
   * the coordinator only after a person presses Do it.
   */
  mcp_write: z.object({
    org: z.string().regex(/^[\w.-]+$/),
    connector: z.string().regex(/^[\w.-]{1,100}$/),
    tool: z.string().regex(/^[\w.-]{1,64}$/),
    arguments: z.record(z.string(), z.unknown()).default({}),
  }),
  /** An organization's models and their settings, as YAML. */
  org_models: z.object({
    org: z.string().regex(/^[\w.-]+$/),
    text: z.string().max(MAX_ORG_CONFIG_TEXT),
  }),
  /**
   * The account's repositories moved to another, such as a person's into
   * their new organization: Kado follows them there.
   */
  move_account: z.object({
    from: z.string().regex(/^[\w.-]+$/),
    to: z.string().regex(/^[\w.-]+$/),
  }),
  /** Launch or schedule an approved GraphFlow diagram that crosses a boundary. */
  workflow_launch: z
    .object({
      org: z.string().regex(/^[\w.-]+$/),
      workflow: z.string().min(1).max(64),
      version: z.string().min(1).max(64).optional(),
      inputs: WorkflowInputs.refine(
        (v) => Object.keys(v).length <= MAX_INPUTS,
        {
          message: "too many inputs",
        },
      ),
      mode: z.enum(["run", "schedule"]).default("run"),
      interval: z.string().min(1).max(40).optional(),
      timezone: z.string().min(1).max(64).optional(),
    })
    .superRefine((v, ctx) => {
      const problem =
        v.mode === "schedule"
          ? scheduleProblem(v.interval, v.timezone)
          : undefined;
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
} as const;

export type ProposalKind = keyof typeof PROPOSALS;

const ownerOf = boardOwner;

/**
 * Changes the assistant proposes. Nothing happens until a person presses
 * Do it, and who may do what is checked when it's proposed and again then.
 */
/** " verb a, b;" for a non-empty list, or nothing. */
const list = (values: unknown, verb: string) =>
  (values as Array<string> | undefined)?.length
    ? `${verb} ${(values as Array<string>).join(", ")};`
    : "";

export class Proposals {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly github: AssistantGitHub,
    private readonly boards: GitHubBoards,
    private readonly now: () => Date = () => new Date(),
    private readonly mcp?: McpTools,
    /** The GraphFlow runtime, when the installation has one. */
    private readonly graphflow?: GraphflowRuntime,
  ) {}

  /** The registry's plan for a launch, checked against the runtime now. */
  private async launchPlan(p: Record<string, unknown>) {
    if (!this.graphflow) {
      throw new Refused("this installation has no GraphFlow runtime");
    }
    const req = p as unknown as LaunchRequest;
    const plan = await planLaunch(
      (await this.coordinator.getOrgWorkflows(req.org))?.config,
      this.graphflow,
      req,
    );
    if (!plan.ready) throw new Refused(slackSafe(plan.problem));
    return { plan, req, runtime: this.graphflow };
  }

  /** Check, keep and post a proposal. Returns what was proposed. */
  public async propose(
    kind: ProposalKind,
    input: unknown,
    context: AssistantContext,
  ): Promise<string> {
    const parsed = PROPOSALS[kind].safeParse(input);
    if (!parsed.success) {
      throw new Refused(
        parsed.error.issues
          .map((i) => `${i.path.join(".") || kind}: ${i.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data as Record<string, unknown>;
    await this.check(kind, payload, context.owners, context.login);
    const summary = await this.summarize(kind, payload, context);
    const id = newId("prp");
    await this.coordinator.putProposal({
      id,
      kind,
      payload,
      summary,
      team: context.team,
      channel: context.channel,
      threadTs: context.threadTs,
      user: context.user,
      createdAt: this.now().toISOString(),
    });
    // A post that's refused (references to fix) leaves no proposal behind.
    try {
      await context.post(summary, [
        { type: "section", text: { type: "mrkdwn", text: summary } },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: DO_IT,
              style: "primary",
              text: { type: "plain_text", text: "Do it" },
              value: id,
            },
            {
              type: "button",
              action_id: DISCARD,
              text: { type: "plain_text", text: "Discard" },
              value: id,
            },
          ],
        },
      ]);
    } catch (error) {
      if (error instanceof Refused) await this.coordinator.takeProposal(id);
      throw error;
    }
    return summary;
  }

  /**
   * Someone pressed Do it: check they may, then carry it out. Returns what
   * to say, or undefined when it's gone (done or discarded already).
   */
  public async apply(
    id: string,
    by: {
      team: string;
      login?: string;
      owners: ReadonlyArray<string>;
      /** Only a proposal made in this channel, such as one person's terminal. */
      channel?: string;
    },
  ): Promise<{ proposal: ProposalRecord; result: string } | undefined> {
    // Taken only if it's theirs: someone else's stays for its owner.
    const proposal = await this.coordinator.takeProposal(id, {
      team: by.team,
      ...(by.channel === undefined ? {} : { channel: by.channel }),
    });
    if (!proposal) return undefined;
    if (
      proposal.team !== by.team ||
      (by.channel !== undefined && proposal.channel !== by.channel)
    ) {
      // Not theirs to act on: leave it for whoever's it is.
      await this.coordinator.putProposal(proposal);
      return undefined;
    }
    try {
      await this.check(
        proposal.kind as ProposalKind,
        proposal.payload,
        by.owners,
        by.login,
      );
      const result = await this.carryOut(
        proposal.kind as ProposalKind,
        proposal.payload,
        proposal,
        by.login,
      );
      return { proposal, result };
    } catch (error) {
      // Put it back so someone who may can still do it.
      await this.coordinator.putProposal(proposal);
      if (error instanceof Refused) {
        return { proposal, result: `Not done: ${error.message}.` };
      }
      throw error;
    }
  }

  /**
   * Do what a person plainly asked for, now: the same checks as a proposal,
   * against the person asking, with no Do it step. Closing issues stays
   * with people. Returns what was done.
   */
  public async act(
    kind: "issue" | "card_changes",
    input: unknown,
    context: AssistantContext,
  ): Promise<string> {
    if (context.checkin || !context.login) {
      throw new Refused(
        "only a signed-in person can ask for that; propose it instead",
      );
    }
    const parsed = PROPOSALS[kind].safeParse(input);
    if (!parsed.success) {
      throw new Refused(
        parsed.error.issues
          .map((i) => `${i.path.join(".") || kind}: ${i.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data as Record<string, unknown>;
    if (
      kind === "card_changes" &&
      (payload.changes as Array<{ close?: boolean }>).some((c) => c.close)
    ) {
      throw new Refused("closing issues stays with people");
    }
    await this.check(kind, payload, context.owners, context.login);
    return this.carryOut(
      kind,
      payload,
      {
        id: "direct",
        kind,
        payload,
        summary: "",
        team: context.team,
        channel: context.channel,
        threadTs: context.threadTs,
        user: context.user,
        createdAt: this.now().toISOString(),
      },
      undefined,
      context.progress,
    );
  }

  public async discard(id: string, team: string, channel?: string) {
    // One conditional delete: someone else's proposal is never taken out.
    const proposal = await this.coordinator.takeProposal(id, {
      team,
      ...(channel === undefined ? {} : { channel }),
    });
    if (!proposal) return undefined;
    if (
      proposal.team === team &&
      (channel === undefined || proposal.channel === channel)
    ) {
      return proposal;
    }
    // Only reached when the store ignored the condition: put it back.
    await this.coordinator.putProposal(proposal);
    return undefined;
  }

  /** Who may do this, and is it within the workspace? Throws Refused. */
  /** An account this workspace may move into: unlinked, or linked here. */
  private async linkable(account: string, team: string) {
    const link = await this.coordinator.getOrgLink(account);
    if (link && link.team !== team) {
      throw new Refused(
        `${account} belongs to another Slack workspace, so Kado can't move this one into it`,
      );
    }
  }

  /**
   * Where the repositories Kado keeps something for on `from` live now, as
   * GitHub says: the ones now on `to`, and the ones still on `from`.
   */
  private async moves(from: string, to: string) {
    const moving: Array<{ from: string; to: string }> = [];
    const staying: Array<string> = [];
    for (const name of await this.coordinator.repositoriesOf(from)) {
      const now = await this.github.currentName(name, to);
      if (now && orgOf(now) === to.toLowerCase()) {
        moving.push({ from: name, to: now });
      } else {
        staying.push(name);
      }
    }
    return { moving, staying };
  }

  /** A proposal's Figma scope, or why it isn't one. */
  private figmaScope(p: Record<string, unknown>): FigmaWriteScope {
    const scope = FigmaWriteScope.safeParse(p);
    if (!scope.success) {
      throw new Refused(scope.error.issues.map((i) => i.message).join("; "));
    }
    return scope.data;
  }

  private async check(
    kind: ProposalKind,
    p: Record<string, unknown>,
    owners: ReadonlyArray<string>,
    login: string | undefined,
  ) {
    const repo = p.repository ? textValue.parse(p.repository) : undefined;
    const board = p.board ? textValue.parse(p.board) : undefined;
    if (repo) this.github.visibleOwner(owners, ownerOf(repo));
    if (board) {
      this.github.visibleOwner(owners, ownerOf(board));
      await this.github.requireOrgBoards(ownerOf(board));
    }
    switch (kind) {
      case "board_settings":
        await this.github.requireOrgOwner(ownerOf(board!), login);
        return;
      case "repository_settings":
        await this.github.requireRole(repo!, login, "maintain");
        return;
      case "channel_default":
        await this.github.requireRole(repo!, login, "write");
        return;
      case "issue":
        await this.github.requireRole(repo!, login, "write");
        // Each related issue gets a link back: it must be one they could
        // comment on themselves.
        for (const ref of (p.related as Array<string> | undefined) ?? []) {
          const related = ref.split("#")[0];
          this.github.visibleOwner(owners, ownerOf(related));
          await this.github.requireRole(related, login, "write");
        }
        return;
      case "card_changes":
        for (const change of p.changes as Array<{ issue: string }>) {
          const repository = change.issue.split("#")[0];
          this.github.visibleOwner(owners, ownerOf(repository));
          await this.github.requireRole(repository, login, "write");
        }
        return;
      case "sprint_rollover":
        // Moves many people's cards: an owner of the board's organization.
        await this.github.requireOrgOwner(ownerOf(board!), login);
        return;
      case "checkin_here":
        await this.github.requireOrgOwner(ownerOf(board!), login);
        if (!(await this.followed(board!))) {
          throw new Refused(
            `Kado doesn't follow ${await this.nameOf(board!)} yet; follow it first`,
          );
        }
        return;
      case "move_account": {
        const from = textValue.parse(p.from);
        const to = textValue.parse(p.to);
        this.github.visibleOwner(owners, from);
        if (from.toLowerCase() === to.toLowerCase()) {
          throw new Refused("that's the same account");
        }
        // Theirs to leave, and theirs to move into.
        await this.github.requireOrgOwner(from, login);
        await this.github.requireInstalled(to);
        await this.github.requireOrgOwner(to, login);
        return;
      }
      case "org_settings": {
        const org = textValue.parse(p.org);
        await this.requireKadoAdmin(org, owners, login);
        await this.orgSettings(org, p.settings as Record<string, unknown>);
        return;
      }
      case "role_settings": {
        const org = textValue.parse(p.org);
        await this.requireKadoAdmin(org, owners, login);
        if (p.remove) {
          if (
            !(await this.coordinator.getOrgRole(org, textValue.parse(p.name)))
          ) {
            throw new Refused(
              `${org} hasn't set a role ${textValue.parse(p.name)}`,
            );
          }
          return;
        }
        this.roleOf(p);
        return;
      }
      case "org_models": {
        const org = textValue.parse(p.org);
        await this.requireKadoAdmin(org, owners, login);
        this.modelsOf(textValue.parse(p.text));
        return;
      }
      case "figma_write": {
        await this.requireKadoAdmin(textValue.parse(p.org), owners, login);
        if (!p.remove) this.figmaScope(p);
        return;
      }
      case "workflow_launch": {
        this.github.visibleOwner(owners, String(p.org));
        if (!login) {
          throw new Refused("only a signed-in person can launch a workflow");
        }
        await this.github.requireOrgMember(String(p.org), login);
        // A schedule keeps running: an org owner or Kado admin deploys it.
        if (p.mode === "schedule") {
          await this.requireKadoAdmin(String(p.org), owners, login);
        }
        await this.launchPlan(p);
        return;
      }
      case "mcp_write": {
        await this.requireKadoAdmin(String(p.org), owners, login);
        if (!this.mcp) throw new Refused("MCP connectors aren't set up here");
        const org = String(p.org);
        const tool = String(p.tool);
        if (!(await this.mcp.isWrite(org, String(p.connector), tool))) {
          throw new Refused(`${tool} isn't a write tool`);
        }
        this.mcp.check((p.arguments ?? {}) as Record<string, unknown>);
        return;
      }
    }
  }

  /**
   * Kado org settings (hours, roles, models) are set once for the Kado
   * org, named by its id or any of its GitHub organizations: by one of its
   * admins, or an owner of one of its GitHub organizations this workspace
   * directs.
   */
  private async requireKadoAdmin(
    org: string,
    owners: ReadonlyArray<string>,
    login: string | undefined,
  ) {
    const scope = await this.coordinator.kadoOrgFor({ id: org });
    const visible = scope.githubOrgs.filter((g) =>
      owners.some((o) => o.toLowerCase() === g),
    );
    if (!visible.length) {
      // Says the organization isn't one this workspace directs.
      this.github.visibleOwner(owners, org);
    }
    if (this.coordinator.kadoOrgs.isAdmin(scope, login)) return scope;
    let refused: unknown;
    for (const githubOrg of visible.length ? visible : [org]) {
      try {
        await this.github.requireOrgOwner(githubOrg, login);
        return scope;
      } catch (error) {
        refused = error;
      }
    }
    throw refused;
  }

  /** A proposed role read and checked, or a refusal saying what's wrong. */
  private roleOf(p: Record<string, unknown>) {
    if (!p.text) {
      throw new Refused("give the role's markdown, or remove it");
    }
    try {
      return parseRoleFile(textValue.parse(p.name), textValue.parse(p.text));
    } catch (error) {
      throw new Refused(roleError(error));
    }
  }

  /** Proposed models read and checked; undefined to clear them. */
  private modelsOf(text: string): OrgConfig | undefined {
    if (!text.trim()) return undefined;
    const read = parseOrgConfig(text);
    if ("error" in read) throw new Refused(read.error);
    return read.config;
  }

  /** What people call a board: its name on GitHub. */
  private async nameOf(board: string): Promise<string> {
    return (
      (await this.github.project(board).catch(() => undefined))?.title ?? board
    );
  }

  /** Kado's record of a board, however its name is cased. */
  private async followed(board: string) {
    return (await this.coordinator.listBoards()).find(
      (b) => b.board.toLowerCase() === board.toLowerCase(),
    );
  }

  /** An organization's hours with these changes, or a refusal saying why not. */
  private async orgSettings(
    org: string,
    changes: Record<string, unknown>,
  ): Promise<OrgSettings> {
    const parsed = OrgSettings.safeParse({
      ...(await this.coordinator.getOrgSettings(org)),
      ...changes,
    });
    if (!parsed.success) {
      throw new Refused(parsed.error.issues.map((i) => i.message).join("; "));
    }
    return parsed.data;
  }

  private async summarize(
    kind: ProposalKind,
    p: Record<string, unknown>,
    context: AssistantContext,
  ): Promise<string> {
    const name = p.board ? await this.nameOf(textValue.parse(p.board)) : "";
    switch (kind) {
      case "checkin_here": {
        const board = textValue.parse(p.board);
        if (!p.enabled) return `*Stop checking in on ${name}* here.`;
        const hours = await this.coordinator.getOrgSettings(ownerOf(board));
        return [
          `*Check in on ${name} in this channel*`,
          `• ${hours.days.join(", ")}, ${hours.start} to ${hours.end} (${hours.timeZone}), every ${hours.checkinEveryHours} hours`,
          "• I look for stuck work, unanswered feedback and reviews that need a nudge, act on Kado's own work, and post here only when there's something to say",
        ].join("\n");
      }
      case "move_account": {
        await this.linkable(textValue.parse(p.to), context.team);
        const { moving, staying } = await this.moves(
          textValue.parse(p.from),
          textValue.parse(p.to),
        );
        return [
          `*Move Kado from ${textValue.parse(p.from)} to ${textValue.parse(p.to)}*`,
          moving.length
            ? `• Repositories that moved, with their settings, PRs and unfinished work: ${moving.map((m) => `${m.from} → ${m.to}`).join(", ")}`
            : "• No repositories Kado knows have moved yet",
          staying.length
            ? `• Still on ${textValue.parse(p.from)}, so it stays linked until they move: ${staying.join(", ")}`
            : `• ${textValue.parse(p.from)}'s machines, working hours and notes go to ${textValue.parse(p.to)}, and ${textValue.parse(p.from)} is unlinked from this workspace`,
        ].join("\n");
      }
      case "workflow_launch": {
        const { plan, req } = await this.launchPlan(p);
        const { name: flow, version } = plan.picked.resolved;
        const inputs = Object.entries(plan.inputs).map(
          ([k, v]) => `• ${slackSafe(k)}: ${slackSafe(v)}`,
        );
        return [
          `*${req.mode === "schedule" ? `Deploy ${slackSafe(flow)}@${slackSafe(version)} on a schedule (${slackSafe(req.interval)})` : `Launch ${slackSafe(flow)}@${slackSafe(version)}`}* for ${slackSafe(req.org)}`,
          ...inputs,
          `• Crosses: ${plan.boundaries.map(slackSafe).join(" and ") || "a schedule that keeps running"}`,
        ].join("\n");
      }
      case "org_settings": {
        const next = await this.orgSettings(
          textValue.parse(p.org),
          p.settings as Record<string, unknown>,
        );
        return `*Working hours for ${textValue.parse(p.org)}*: ${next.days.join(", ")}, ${next.start} to ${next.end} (${next.timeZone}); check-ins every ${next.checkinEveryHours} hours.`;
      }
      case "role_settings": {
        const org = textValue.parse(p.org);
        const roleName = textValue.parse(p.name);
        if (p.remove) {
          return builtInRole(roleName)
            ? `*Remove ${org}'s ${roleName} role*, so Kado's built-in ${builtInRole(roleName)!.displayName} is used again.`
            : `*Remove ${org}'s ${roleName} role.* Work no longer goes to it.`;
        }
        const role = this.roleOf(p);
        const replaces = builtInRole(roleName)
          ? ` (replaces the built-in ${builtInRole(roleName)!.displayName})`
          : (await this.coordinator.getOrgRole(org, roleName))
            ? " (replaces the one set now)"
            : "";
        return [
          `*Set ${org}'s ${role.displayName} role*${replaces}:`,
          `• ${role.description}`,
          role.machine
            ? `• Size ${role.size}${role.prefer ? ", free models first" : ""}${role.cost ? `, ${role.cost} models only` : ""}; agents ${role.agents.join(", ") || "any"}; needs ${role.needs.join(", ") || "nothing extra"}${role.image ? `; image \`${role.image}\`` : ""}`
            : "• Needs no machine: answered in Kado",
          ...(role.instructions
            ? [
                "• Instructions:",
                "> " + role.instructions.split("\n").join("\n> "),
              ]
            : []),
        ].join("\n");
      }
      case "figma_write": {
        const org = textValue.parse(p.org);
        if (p.remove) {
          return `*Stop Kado writing to ${org}'s Figma.* The Designer only reads it again.`;
        }
        const scope = this.figmaScope(p);
        return [
          `*Let Kado's Designer write to ${org}'s Figma*, ${scope.mode === "edit" ? "adding pages and frames, and updating frames Kado made itself (never ones people made)" : "adding new pages and frames only"}:`,
          ...(scope.files.length ? [`• Files: ${scope.files.join(", ")}`] : []),
          ...(scope.projects.length
            ? [`• Projects: ${scope.projects.join(", ")}`]
            : []),
          "• Uses the Figma token already connected (`kado org figma`).",
        ].join("\n");
      }
      case "mcp_write": {
        // Nothing the agent wrote may close the code span or start a line.
        const plain = (v: unknown) =>
          String(v)
            .replace(/[`*_~<>&\r\n]+/g, " ")
            .slice(0, 100);
        const args = JSON.stringify(p.arguments ?? {})
          .replace(/`/g, "'")
          .replace(/[\r\n\u2028\u2029]+/g, " ");
        return [
          `*Run ${plain(p.tool)} on ${plain(p.org)}'s ${plain(p.connector)} connector.* It changes things there.`,
          `• Arguments: \`${args.length > 500 ? `${args.slice(0, 500)}…` : args}\``,
        ].join("\n");
      }
      case "org_models": {
        const org = textValue.parse(p.org);
        const config = this.modelsOf(textValue.parse(p.text));
        if (!config) {
          return `*Clear ${org}'s models*, so Kado's built-in models and settings are used.`;
        }
        const s = config.settings;
        return [
          `*Set ${org}'s models:*`,
          ...(config.models.length
            ? config.models.map(
                (m) =>
                  `• ${m.name}: ${m.size}, ${m.cost}, on ${m.agent}${m.model ? ` (${m.model})` : ""}`,
              )
            : ["• No models of its own: Kado's built-ins"]),
          `• Label prefix \`${s.labelPrefix}\`${s.startLabel ? `; start label \`${s.startLabel}\`` : ""}${
            s.defaults && Object.keys(s.defaults).length
              ? `; defaults ${Object.entries(s.defaults)
                  .map(([k, v]) => `${k} → ${v}`)
                  .join(", ")}`
              : ""
          }${s.freeHeadStartMinutes !== undefined ? `; free models get ${s.freeHeadStartMinutes} minute(s) first` : ""}${s.approach ? `; approach \`${s.approach}\`` : ""}`,
          ...(s.roleImages && Object.keys(s.roleImages).length
            ? [
                `• Role images: ${Object.entries(s.roleImages)
                  .map(([k, v]) => `${k} → \`${v}\``)
                  .join(", ")}`,
              ]
            : []),
        ].join("\n");
      }
      case "board_settings": {
        const s = p.settings as BoardSettings;
        return [
          `*Follow ${name}* with these settings:`,
          `• Columns (field ${s.field}): ${
            Object.entries(s.columns)
              .map(([k, v]) => `${k} → ${v}`)
              .join(", ") || "none"
          }`,
          `• Start only from: ${s.ready?.join(", ") ?? "any column"}`,
          ...(s.rules ? [`• Rules for starting cards: ${s.rules}`] : []),
          `• Sprint: ${s.issues.sprint === "current" ? `fill ${s.issues.sprintField} with the current sprint` : "leave it"}; labels ${s.issues.labels}; issue type ${s.issues.type}`,
          ...(s.notes
            ? [
                "• Notes for the agent:",
                "> " + s.notes.split("\n").join("\n> "),
              ]
            : []),
        ].join("\n");
      }
      case "repository_settings": {
        const s = p.settings as RepositorySettings;
        const checks =
          s.checks === "none"
            ? "none (PRs open ready, not validated)"
            : s.checks
              ? `draft: ${s.checks.draft.join(", ") || "none"}; ready: ${s.checks.ready.join(", ") || "none"}`
              : "not set";
        return [
          `*Set up ${textValue.parse(p.repository)}:*`,
          `• PRs target: ${s.base ?? "the default branch"}`,
          `• Branches: \`${s.branch}\`${
            s.types
              ? ` (types ${Object.entries(s.types)
                  .map(([k, v]) => `${k}→${v}`)
                  .join(", ")})`
              : ""
          }`,
          `• Checks: ${checks}`,
          ...(s.related
            ? [
                `• Related repositories: ${
                  s.related.map((r) => r.repository).join(", ") || "none"
                }`,
              ]
            : []),
          ...(s.notes
            ? [
                "• Notes for the agent:",
                "> " + s.notes.split("\n").join("\n> "),
              ]
            : []),
        ].join("\n");
      }
      case "channel_default":
        return `*Make ${textValue.parse(p.repository)} this channel's default repository.*`;
      case "issue":
        return [
          `*Open an issue in ${textValue.parse(p.repository)}:* ${textValue.parse(p.title)}`,
          ...(textValue.parse(p.body)
            ? ["> " + textValue.parse(p.body).split("\n").join("\n> ")]
            : []),
          `• Labels: ${(p.labels as Array<string>).join(", ") || "none"}${p.type ? `; type ${textValue.parse(p.type)}` : ""}`,
          ...((p.assignees as Array<string>)?.length
            ? [`• Assigned to ${(p.assignees as Array<string>).join(", ")}`]
            : []),
          ...((p.related as Array<string>)?.length
            ? [`• Related to ${(p.related as Array<string>).join(", ")}`]
            : []),
          ...(p.board
            ? [
                `• On ${name}${p.column ? ` in ${textValue.parse(p.column)}` : ""}${p.sprint ? `, sprint ${textValue.parse(p.sprint)}` : ""}`,
              ]
            : []),
        ].join("\n");
      case "card_changes": {
        const changes = p.changes as Array<Record<string, unknown>>;
        // People decide by what a card is, not its number: show its title.
        const named = await Promise.all(
          changes.map((c) => this.cardName(textValue.parse(c.issue))),
        );
        return [
          `*Change ${changes.length} card(s) on ${name}:*`,
          ...changes.map((c, i) =>
            [
              `• ${named[i]}:`,
              c.column ? ` move to ${textValue.parse(c.column)};` : "",
              c.sprint ? ` sprint ${textValue.parse(c.sprint)};` : "",
              (c.add_labels as Array<string> | undefined)?.length
                ? ` add ${(c.add_labels as Array<string>).join(", ")};`
                : "",
              list(c.remove_labels, " remove"),
              list(c.add_assignees, " assign"),
              list(c.remove_assignees, " unassign"),
              c.close ? " close the issue;" : "",
              c.archive ? " archive the card;" : "",
            ].join(""),
          ),
        ].join("\n");
      }
      case "sprint_rollover": {
        const plan = await this.rolloverPlan(
          textValue.parse(p.board),
          context.login,
        );
        return [
          `*Roll ${plan.items.length} open card(s) on ${name} from ${plan.from} to ${plan.to}:*`,
          ...plan.items
            .slice(0, 30)
            .map((i) => `• ${i.issue ? `${i.issue} ${i.title}` : i.title}`),
          ...(plan.items.length > 30
            ? [`…and ${plan.items.length - 30} more`]
            : []),
        ].join("\n");
      }
    }
  }

  /** An issue as people know it: linked, with its title. */
  private async cardName(ref: string): Promise<string> {
    const issue = await this.github.issue(ref).catch(() => undefined);
    if (!issue?.title) return ref;
    return `<${issue.html_url}|${ref}> ${issue.title}`;
  }

  private async carryOut(
    kind: ProposalKind,
    p: Record<string, unknown>,
    proposal: ProposalRecord,
    /** Who pressed Do it, kept with settings they change. */
    login?: string,
    /** Told the new issue's link as soon as it exists. */
    created?: (link: string) => void,
  ): Promise<string> {
    switch (kind) {
      case "board_settings": {
        const { indexed } = await this.boards.set(
          textValue.parse(p.board),
          p.settings as BoardSettings,
        );
        return `Following ${await this.nameOf(textValue.parse(p.board))} (${indexed} card(s) read).`;
      }
      case "checkin_here": {
        const board = textValue.parse(p.board);
        const followed = (await this.followed(board))!;
        const title = (await this.github.project(board).catch(() => undefined))
          ?.title;
        const record = await this.coordinator.putBoard(
          board,
          {
            ...followed.settings,
            checkin: {
              team: proposal.team,
              channel: proposal.channel,
              enabled: Boolean(p.enabled),
            },
          },
          { ...followed.project, ...(title ? { title } : {}) },
        );
        return p.enabled
          ? `I'll check in on ${boardName(record)} here during working hours.`
          : `I've stopped checking in on ${boardName(record)}.`;
      }
      case "move_account": {
        const from = textValue.parse(p.from);
        const to = textValue.parse(p.to);
        // Checked before anything moves: another workspace's account is
        // never written to.
        await this.linkable(to, proposal.team);
        const { moving, staying } = await this.moves(from, to);
        if (!(await this.coordinator.getOrgLink(to))) {
          await this.coordinator.linkOrg(to, proposal.team, proposal.user);
          this.github.serveLinked(to);
        }
        for (const m of moving) {
          await this.coordinator.moveRepository(m.from, m.to);
        }
        if (staying.length) {
          return `Moved ${moving.length} repositor${moving.length === 1 ? "y" : "ies"} to ${to}. ${staying.join(", ")} ${staying.length === 1 ? "is" : "are"} still on ${from}, so ${from} stays linked; tell me again once ${staying.length === 1 ? "it moves" : "they move"}.`;
        }
        await this.coordinator.moveOwner(from, to, proposal.team);
        return `Kado works on ${to} now: ${moving.length} repositor${moving.length === 1 ? "y" : "ies"} moved, with ${from}'s machines, working hours and notes, and ${from} is unlinked.${await this.github.boardsNote(to)}`;
      }
      case "workflow_launch": {
        const { plan, req, runtime } = await this.launchPlan(p);
        return carryOutLaunch(
          plan,
          runtime,
          req,
          {
            org: req.org,
            thread: `${proposal.team}:${proposal.channel}:${proposal.threadTs}`,
            requestedBy: login ?? proposal.user,
          },
          proposal.id,
        );
      }
      case "org_settings": {
        const org = textValue.parse(p.org);
        await this.coordinator.putOrgSettings(
          org,
          await this.orgSettings(org, p.settings as Record<string, unknown>),
        );
        return `${org}'s working hours are set.`;
      }
      case "role_settings": {
        const org = textValue.parse(p.org);
        const roleName = textValue.parse(p.name);
        const by = login;
        if (p.remove) {
          await this.coordinator.removeOrgRole(org, roleName);
          return builtInRole(roleName)
            ? `${org}'s ${roleName} role is removed; the built-in is back.`
            : `${org}'s ${roleName} role is removed.`;
        }
        const record = await this.coordinator.putOrgRole(
          org,
          roleName,
          textValue.parse(p.text),
          by,
        );
        return `${org}'s ${record.role.displayName} role is set.`;
      }
      case "figma_write": {
        const org = textValue.parse(p.org);
        await this.coordinator.setFigmaWrite(
          org,
          p.remove ? null : this.figmaScope(p),
          login ?? "admin",
        );
        return p.remove
          ? `Kado no longer writes to ${org}'s Figma.`
          : `${org}'s Designer may write to the Figma files and projects you named.`;
      }
      case "mcp_write": {
        if (!this.mcp) throw new Refused("MCP connectors aren't set up here");
        const reply = await this.mcp.applyApproved({
          org: String(p.org),
          connector: String(p.connector),
          tool: String(p.tool),
          arguments: (p.arguments ?? {}) as Record<string, unknown>,
        });
        return `Ran ${String(p.tool)} on ${String(p.connector)}. It answered:\n${reply}`;
      }
      case "org_models": {
        const org = textValue.parse(p.org);
        const record = await this.coordinator.putOrgModels(
          org,
          textValue.parse(p.text),
          login,
        );
        return record
          ? `${org}'s models are set.`
          : `${org}'s models are cleared; Kado's built-ins stand in.`;
      }
      case "repository_settings": {
        // A proposal that leaves related repositories out keeps the ones
        // set; an empty list removes them.
        const settings = p.settings as RepositorySettings;
        const related =
          settings.related ??
          (await this.coordinator.getRepository(textValue.parse(p.repository)))
            ?.settings.related;
        await this.coordinator.putRepository(textValue.parse(p.repository), {
          ...settings,
          ...(related ? { related } : {}),
        });
        return `${textValue.parse(p.repository)} is set up.`;
      }
      case "channel_default":
        await this.coordinator.putSlackChannel(
          proposal.team,
          proposal.channel,
          {
            repository: textValue.parse(p.repository),
          },
        );
        return `Requests here go to ${textValue.parse(p.repository)} unless they name another repository.`;
      case "issue":
        return this.openIssue(p, created);
      case "card_changes":
        return this.changeCards(
          textValue.parse(p.board),
          p.changes as Array<Record<string, unknown>>,
        );
      case "sprint_rollover": {
        const plan = await this.rolloverPlan(
          textValue.parse(p.board),
          undefined,
        );
        await this.changeCards(
          textValue.parse(p.board),
          plan.items
            .filter((i) => i.issue)
            .map((i) => ({ issue: i.issue!, sprint: "next" })),
        );
        return `Moved ${plan.items.length} card(s) to ${plan.to}.`;
      }
    }
  }

  private async openIssue(
    p: Record<string, unknown>,
    created?: (link: string) => void,
  ): Promise<string> {
    const repository = textValue.parse(p.repository);
    const related = (p.related as Array<string> | undefined) ?? [];
    // The same problem may already have a card: say so there, file nothing.
    const existing = await this.github.openDuplicate(repository, {
      title: textValue.parse(p.title),
      body: textValue.parse(p.body ?? ""),
    });
    if (existing) {
      const { owner, repo, number } = parseRef(existing.ref);
      await this.github.issueRequest(
        owner,
        repo,
        "POST",
        `/issues/${number}/comments`,
        {
          body: [
            `Someone just reported this again: ${textValue.parse(p.title)}`,
            "",
            textValue.parse(p.body ?? "").trim(),
          ]
            .join("\n")
            .trim(),
        },
      );
      return `Not opened: <${existing.url}|${existing.ref}> is already open for it, so I commented there.`;
    }
    // A card on a board always gets a column: the board's start column
    // when Kado is taking it, or the one asked for. A card with no column
    // sits outside every lane where nobody sees it.
    let column = p.column ? textValue.parse(p.column) : undefined;
    let boardRecord: BoardRecord | undefined;
    if (p.board) {
      boardRecord = (await this.coordinator.listBoards()).find(
        (b) => b.board.toLowerCase() === textValue.parse(p.board).toLowerCase(),
      );
      const kado = this.github.kadoLogin.toLowerCase();
      const taking = ((p.assignees as Array<string> | undefined) ?? []).some(
        (a) => a.replace(/^@/, "").toLowerCase() === kado,
      );
      column ??= taking
        ? (boardRecord?.settings.ready?.[0] ??
          boardRecord?.settings.columns.queued)
        : undefined;
      if (!column) {
        const project = await this.github.project(textValue.parse(p.board));
        const field = boardRecord?.settings.field ?? "Status";
        const names =
          project.selects
            .find((f) => f.name === field)
            ?.options.map((o) => o.name) ?? [];
        throw new Refused(
          `Say which column of ${textValue.parse(p.board)} the card goes in${names.length ? `: ${names.join(", ")}` : ""}. Nothing was opened.`,
        );
      }
    }
    // The board's lookups run before the card exists, so what's left after
    // it is only adding it and setting its fields. They aren't awaited
    // before the card is created: that would put the lookups back in
    // front of createIssue, the latency this saves. A lookup that fails
    // leaves the card open with a note that it isn't on the board.
    const lookups = p.board
      ? Promise.all([
          this.github.project(textValue.parse(p.board)),
          this.github.boardQuery(textValue.parse(p.board), ownerOf(repository)),
        ])
      : undefined;
    // Observe an early rejection while createIssue runs; awaiting lookups below
    // still reports the failure beside the opened card.
    lookups?.catch((error: unknown) => error);
    const issue = await this.github.createIssue({
      repository,
      title: textValue.parse(p.title),
      body: [
        textValue.parse(p.body),
        ...(related.length
          ? ["", ...related.map((r) => `Related to ${r}`)]
          : []),
      ]
        .join("\n")
        .trim(),
      labels: p.labels as Array<string>,
      type: p.type ? textValue.parse(p.type) : undefined,
      assignees: (p.assignees as Array<string> | undefined) ?? [],
    });
    created?.(issue.html_url);
    // The other side links back, so either issue leads to the other.
    const linkBacks = Promise.all(
      related.map((ref) => {
        const { owner, repo, number } = parseRef(ref);
        return this.github
          .issueRequest(owner, repo, "POST", `/issues/${number}/comments`, {
            body: `Follow-up opened in ${repository}#${issue.number}.`,
          })
          .catch(() => undefined);
      }),
    );
    const placed: Array<string> = [];
    let failure: string | undefined;
    if (lookups) {
      // The card exists now: a placement failure must not hide its link.
      try {
        const [project, query] = await lookups;
        const item = await this.github.addToBoard(
          query,
          project,
          issue.node_id,
        );
        const record = boardRecord;
        const field = record?.settings.field ?? "Status";
        // Column and sprint are separate fields: set together.
        const [, title] = await Promise.all([
          column
            ? this.github.setColumn(query, project, item, field, column)
            : undefined,
          p.sprint && p.sprint !== "none"
            ? this.github.setSprint(
                query,
                project,
                item,
                record?.settings.issues.sprintField ?? "Sprint",
                p.sprint as "current" | "next",
              )
            : undefined,
        ]);
        if (column) placed.push(column);
        if (title) placed.push(title);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }
    await linkBacks;
    return `Opened <${issue.html_url}|${repository}#${issue.number}>${placed.length ? ` (${placed.join(", ")})` : ""}.${failure ? ` Placing it on the board failed (${failure}): check its Status and Sprint.` : ""}`;
  }

  private async changeCards(
    board: string,
    changes: ReadonlyArray<Record<string, unknown>>,
  ): Promise<string> {
    const project = await this.github.project(board);
    const record = (await this.coordinator.listBoards()).find(
      (b) => b.board.toLowerCase() === board.toLowerCase(),
    );
    const field = record?.settings.field ?? "Status";
    const sprintField = record?.settings.issues.sprintField ?? "Sprint";
    const done: Array<string> = [];
    const failed: Array<string> = [];
    for (const change of changes) {
      const ref = textValue.parse(change.issue);
      try {
        const issue = await this.github.issue(ref);
        const query = await this.github.boardQuery(board, issue.owner);
        const item = await this.github.addToBoard(
          query,
          project,
          issue.node_id,
        );
        if (change.column) {
          await this.github.setColumn(
            query,
            project,
            item,
            field,
            textValue.parse(change.column),
          );
        }
        if (change.sprint) {
          await this.github.setSprint(
            query,
            project,
            item,
            sprintField,
            change.sprint as "current" | "next" | "none",
          );
        }
        const labels = change.add_labels as Array<string> | undefined;
        if (labels?.length) {
          await this.github.issueRequest(
            issue.owner,
            issue.repo,
            "POST",
            `/issues/${issue.number}/labels`,
            { labels },
          );
        }
        for (const label of (change.remove_labels as Array<string>) ?? []) {
          await this.github.issueRequest(
            issue.owner,
            issue.repo,
            "DELETE",
            `/issues/${issue.number}/labels/${encodeURIComponent(label)}`,
          );
        }
        const add = change.add_assignees as Array<string> | undefined;
        if (add?.length) {
          await this.github.issueRequest(
            issue.owner,
            issue.repo,
            "POST",
            `/issues/${issue.number}/assignees`,
            { assignees: add },
          );
        }
        const remove = change.remove_assignees as Array<string> | undefined;
        if (remove?.length) {
          await this.github.issueRequest(
            issue.owner,
            issue.repo,
            "DELETE",
            `/issues/${issue.number}/assignees`,
            { assignees: remove },
          );
        }
        if (change.close) {
          await this.github.issueRequest(
            issue.owner,
            issue.repo,
            "PATCH",
            `/issues/${issue.number}`,
            { state: "closed" },
          );
        }
        if (change.archive) await this.github.archive(query, project, item);
        done.push(ref);
      } catch (error) {
        failed.push(
          `${ref} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    return [
      `Changed ${done.length} card(s).`,
      ...(failed.length ? [`Couldn't change: ${failed.join("; ")}.`] : []),
    ].join(" ");
  }

  /** Open cards in the running sprint, to move to the next. */
  private async rolloverPlan(board: string, login: string | undefined) {
    const project = await this.github.project(board);
    const record = (await this.coordinator.listBoards()).find(
      (b) => b.board.toLowerCase() === board.toLowerCase(),
    );
    const field =
      project.iterations.find(
        (i) => i.name === (record?.settings.issues.sprintField ?? "Sprint"),
      ) ?? project.iterations[0];
    if (!field) throw new Refused(`${board} has no sprint field`);
    const { current, next } = sprintsOn(field.iterations, this.github.todayIs);
    if (!current || !next) {
      throw new Refused(
        `${board} needs a running sprint and a next one to roll over`,
      );
    }
    const items = (await this.github.items(board, login)).filter(
      (i) =>
        !i.archived &&
        i.state === "OPEN" &&
        i.sprint?.field === field.name &&
        i.sprint.id === current.id,
    );
    return { from: current.title, to: next.title, items };
  }
}
