import { createHmac } from "node:crypto";
import {
  DESIGN_OPTIONS_INSTRUCTIONS,
  DESIGNER_ROLE,
  deliveryPolicy,
  fenceUntrusted,
  type GateNeed,
  type GateSettings,
  PLAN_INSTRUCTIONS,
  PLAN_MARKER,
  needsPlan,
  resolveWorkflow,
  type QaPlan,
  type RoleDefinition,
} from "@kado/protocol";
import { IMAGE_TYPES, type FoundImage } from "../attachments";
import {
  boardName,
  type Coordinator,
  type CreateTaskInput,
  type HoldReason,
  type TaskRecord,
} from "../coordinator";
import { applyRules } from "./card-rules";
import { CoordinatorError } from "../errors";
import { safeEqual } from "../ids";
import type { IncomingRequest, IngressEnvelope, Integration } from "../ingress";
import { GitHubError, type GitHubApp } from "./app";
import {
  boardNotes,
  type CardPlace,
  type GitHubBoards,
  type ProjectItemEvent,
} from "./boards";
import {
  unlessUnsupported,
  type OrgMemoryProvider,
  type RenderedMemory,
} from "../memory-provider";
import { HELP_LABEL } from "./fixes";
import { roleFromLabels } from "./labels";
import { figmaLinks, type Figma } from "../figma";
import {
  conversationSection,
  fetchBranchLog,
  fetchConversation,
} from "./conversation";
import { issueImages } from "./images";
import { isKado, memberCheck, membership } from "./members";
import type { ChecksEvent, GitHubPullRequests } from "./pulls";
import { QA, qaPlanOf, type QaStarter } from "./qa";
import { listed } from "./questions";
import { REVIEW, reviewTask } from "./reviews";
import { DependencyWaits } from "./waits";
import { parseOutcome, type WorkflowCards } from "../workflows";
import { cardOfTask } from "./workflow-cards";
import type { AssistantContext } from "../assistant/assistant";
import type { ChatMessage } from "../assistant/model";
import type { HeldActions } from "../guard/held";
import { HELD_COMMAND } from "../guard/outbound";
import type { ModelFor } from "../models/metered";
import { route, type Route } from "../models/router";

export const AGENT_NAMES = ["claude", "codex", "opencode"] as const;

interface User {
  login: string;
  type?: string;
}

/** The task, told to write a plan for approval first when it should. */
const withPlan = (task: CreateTaskInput, plan: boolean): CreateTaskInput =>
  plan && !task.instructions.includes(PLAN_MARKER)
    ? {
        ...task,
        instructions: [task.instructions, "", PLAN_INSTRUCTIONS].join("\n"),
      }
    : task;

/**
 * A Designer's task with no design to build from is told to make options
 * and wait for a pick, on the same approval as a plan; one that has a
 * design is built as it is.
 */
const withDesignOptions = (
  task: CreateTaskInput,
  designer: boolean,
  hasDesign: boolean,
): CreateTaskInput =>
  designer && !hasDesign && !task.instructions.includes(PLAN_MARKER)
    ? {
        ...task,
        instructions: [task.instructions, "", DESIGN_OPTIONS_INSTRUCTIONS].join(
          "\n",
        ),
      }
    : task;

/** An issue as the ready-column sweep reads it from its card's id. */
interface ReadyCard {
  id?: string;
  number: number;
  title: string;
  body?: string | null;
  url: string;
  state: string;
  authorAssociation?: string;
  author?: { login: string } | null;
  issueType?: { name: string } | null;
  labels: { nodes: Array<{ name: string }> };
  assignees: { nodes: Array<{ login: string }> };
  /** Who assigned or labelled it, newest last. */
  timelineItems?: {
    nodes: Array<{
      __typename?: string;
      actor?: { login: string; __typename?: string } | null;
      assignee?: { login?: string } | null;
      label?: { name: string } | null;
    } | null>;
  };
  repository?: {
    name: string;
    nameWithOwner: string;
    defaultBranchRef?: { name: string } | null;
    owner: { login: string; __typename?: string };
  };
}

const READY_CARDS = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Issue {
      id
      number
      title
      body
      url
      state
      authorAssociation
      author { login }
      issueType { name }
      labels(first: 50) { nodes { name } }
      assignees(first: 20) { nodes { login } }
      timelineItems(last: 30, itemTypes: [ASSIGNED_EVENT, LABELED_EVENT]) {
        nodes {
          __typename
          ... on AssignedEvent {
            actor { login __typename }
            assignee { ... on User { login } ... on Bot { login } }
          }
          ... on LabeledEvent {
            actor { login __typename }
            label { name }
          }
        }
      }
      repository {
        name
        nameWithOwner
        defaultBranchRef { name }
        owner { login __typename }
      }
    }
  }
}`;

interface Issue {
  node_id?: string;
  number: number;
  title: string;
  body?: string | null;
  /** How the issue's author relates to the repository, as GitHub says. */
  author_association?: string;
  user?: { login: string };
  html_url: string;
  pull_request?: unknown;
  state?: string;
  labels?: Array<{ name: string }>;
  assignees?: Array<{ login: string }>;
  type?: { name: string } | null;
}

/**
 * Whether GitHub says an author is on the team: the owner, a member or a
 * collaborator. Anyone else (a contributor, a first-timer, nobody) could
 * be anyone. Unknown counts as the team, as before GitHub said.
 */
export const teamAuthor = (association: string | undefined): boolean =>
  !association || /^(OWNER|MEMBER|COLLABORATOR)$/i.test(association);

interface WebhookPayload extends ProjectItemEvent {
  action?: string;
  /** pull_request events. */
  pull_request?: { number: number };
  requested_reviewer?: { login: string };
  organization?: { login: string };
  installation?: { id: number };
  repository?: {
    id: number;
    name: string;
    full_name: string;
    default_branch: string;
    owner: { login: string; type: string };
  };
  sender?: User;
  issue?: Issue;
  assignee?: User;
  /** `labeled` and `unlabeled` events: the label that changed. */
  label?: { name: string };
  comment?: {
    id: number;
    body: string;
    user: User;
    html_url: string;
    created_at?: string;
  };
  /** `organization` events: whose membership changed. */
  membership?: { user?: User | null };
}

export interface GitHubEnvelopePayload {
  readonly event: string;
  readonly body: WebhookPayload;
}

/**
 * Pick an agent from "with codex" in the triggering text or a `kado:codex`
 * label; otherwise the coordinator chooses.
 */
export const requestedAgent = (
  text: string,
  labels: ReadonlyArray<string> = [],
): string | undefined => {
  const fromLabel = labels
    .map((l) => /^kado:(\w+)$/i.exec(l)?.[1]?.toLowerCase())
    .find((a) => a && (AGENT_NAMES as ReadonlyArray<string>).includes(a));
  if (fromLabel) return fromLabel;
  const match = new RegExp(`\\bwith (${AGENT_NAMES.join("|")})\\b`, "i").exec(
    text,
  );
  return match?.[1]?.toLowerCase();
};

const HOLD_MARKER = "<!-- kado:hold -->";

/**
 * When to look at a hold again. Unverified holds back off from a minute to
 * fifteen; holds on a card's column are rechecked every ten minutes in case
 * a card event was missed.
 */
export const nextCheck = (
  reason: HoldReason,
  checks: number,
  now: string,
): string => {
  const ms =
    reason === "unverified"
      ? Math.min(60_000 * 2 ** checks, 15 * 60_000)
      : // Room opens when other work finishes, which no card event says.
        // A card that isn't on its board yet usually lands within seconds.
        reason === "full" || reason === "settling"
        ? 60_000
        : 10 * 60_000;
  return new Date(Date.parse(now) + ms).toISOString();
};

/** Standing guidance for every task: Kado checks its own work. */
export const SELF_CHECK = [
  "## Before you finish",
  "",
  "Run the checks this repository uses (its docs and CI workflows say which), fix what fails, and say in your summary what you ran and the result. Install its dependencies first if they aren't, with the package manager its packageManager field names (bun, pnpm through corepack, or npm).",
  "",
  "End your final message with one line, `PR title: <title>`, naming the change the way this repository requires: follow any PR title check in .github/workflows (such as the allowed types and scopes) and the style of the subjects in git log.",
].join("\n");

const NEED_TEXT: Record<GateNeed, string> = {
  "dynamodb-local":
    "DynamoDB Local (a container runtime, or `java` with the jar at $KADO_DYNAMODB_LOCAL_JAR)",
  synth: "projen synth as your own user (`bunx projen`)",
  browser: "a browser (the Playwright MCP server's Chromium)",
};

/**
 * What a run says about the checks it could and couldn't run, and what the
 * repository's gate needs, so a check isn't silently skipped.
 */
export const gateGuidance = (gate: GateSettings | undefined): string =>
  [
    "## Checks you ran and checks you couldn't",
    "",
    "Say plainly which checks you ran and which you couldn't. For each check you couldn't run (a service, tool or browser this runner lacks, or a command that failed to start), add a line `Not run: <check> - <why>`. Never skip a check without that line, and never call the work ready or validated while a required check hasn't run: a PR with a `Not run:` line stays a draft until its draft CI checks pass or a person marks it ready. A check CI doesn't cover is listed, not held.",
    ...(gate?.needs.length
      ? [
          "",
          `This repository's gate needs ${gate.needs.map((n) => NEED_TEXT[n]).join("; ")}. Use them; report with \`Not run:\` only if one is really missing.`,
        ]
      : []),
    ...(gate?.required.length
      ? ["", "Required checks:", ...gate.required.map((c) => `- \`${c}\``)]
      : []),
  ].join("\n");

/** The organization or user that owns the issue a task came from. */
const ownerOfTask = (task: CreateTaskInput): string | undefined => {
  const owner = task.source.context?.owner;
  return owner === undefined ? undefined : String(owner);
};

/** Asking Kado to stop, once its mention is taken out. */
export const CANCEL =
  /^\s*(cancel|stop)(\s+(that|this|it|the work))?\s*[.!]?\s*$/i;

const withoutMention = (body: string, login: string) =>
  body.replace(
    new RegExp(`@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"),
    "",
  );

const mentions = (body: string, login: string) =>
  new RegExp(
    `(^|[^\\w-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
    "i",
  ).test(body);

/** Whether two logins or label names match, ignoring case. */
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * GitHub through the Kado App. Work starts when an organization member
 * assigns an issue to the `kado` account, adds its start label, or mentions
 * it in a new issue or an issue comment. Everything else, including Kado's own comments, is ignored.
 */
export class GitHubIntegration implements Integration {
  public readonly source = "github";

  private figma?: Figma;
  /** QA runs, asked for or started by a card entering Testing. */
  private qa?: QaStarter;
  /** Workflows bound to cards, when a provider is connected. */
  private workflows?: WorkflowCards;
  /** What the guard held, for a member's allow or deny. */
  private heldActions?: Pick<HeldActions, "decide">;
  /** Tasks waiting on issues and PRs to land; absent without a coordinator. */
  private readonly waits?: DependencyWaits;

  /** Repositories known to have the start label, so it's made once. */
  private readonly labelled = new Set<string>();

  public constructor(
    private readonly app: GitHubApp,
    private readonly webhookSecret: string,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly boards?: GitHubBoards,
    private readonly pulls?: GitHubPullRequests,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly memory?: OrgMemoryProvider,
    /** For replies on an issue that reach its task, such as cancel. */
    private readonly coordinator?: Coordinator,
    /** Talking on GitHub: the router and a turn's instructions. */
    private readonly talk?: {
      readonly router: ModelFor;
      /** An organization's roles, for the router to pick one from. */
      readonly roles?: (
        owner: string,
      ) => Promise<ReadonlyArray<RoleDefinition>>;
      readonly instructions: (
        context: Omit<AssistantContext, "post">,
        history: ReadonlyArray<ChatMessage>,
        text: string,
      ) => Promise<string>;
    },
  ) {
    if (coordinator) {
      this.waits = new DependencyWaits(app, coordinator, log);
    }
  }

  /** Attach the Figma frames an issue links to, read with its org's token. */
  public withFigma(figma: Figma | undefined): this {
    this.figma = figma;
    return this;
  }

  /** Run the workflows boards bind to cards, and take their approvals. */
  public withWorkflows(workflows: WorkflowCards | undefined): this {
    this.workflows = workflows;
    return this;
  }

  /**
   * A task made from an issue whose card resolves to a workflow run by a
   * provider (its labels, or its board, name one): the workflow runs it, with
   * no repository checkout, and the task is not created. False for every other
   * card, which runs the built-in software delivery workflow the usual way.
   */
  public async claim(task: CreateTaskInput): Promise<boolean> {
    const card = cardOfTask(task);
    if (!card || !this.workflows) return false;
    const places = (await this.boards?.workflowPlaces(card.card)) ?? [];
    return this.workflows.intake(card, places);
  }

  /** Test merged work when asked, or when its card enters Testing. */
  public withQa(qa: QaStarter | undefined): this {
    this.qa = qa;
    return this;
  }

  /** Let members allow or deny what the guard held, with a comment. */
  public withHeld(held: Pick<HeldActions, "decide"> | undefined): this {
    this.heldActions = held;
    return this;
  }

  /** The organizations whose Figma token work in `owner` may use. */
  private async figmaOwners(owner: string): Promise<Array<string>> {
    const link = await this.coordinator?.getOrgLink(owner.toLowerCase());
    const workspace = link
      ? await this.coordinator?.getSlackWorkspace(link.team)
      : undefined;
    return [
      owner.toLowerCase(),
      ...(workspace?.owners ?? []).filter((o) => o !== owner.toLowerCase()),
    ];
  }

  public async verify(request: IncomingRequest): Promise<IngressEnvelope> {
    const signature = request.headers["x-hub-signature-256"];
    const event = request.headers["x-github-event"];
    const deliveryId = request.headers["x-github-delivery"];
    if (!signature || !event || !deliveryId) {
      throw new CoordinatorError(
        "unauthorized",
        "missing GitHub webhook headers",
      );
    }
    const expected = `sha256=${createHmac("sha256", this.webhookSecret).update(request.body).digest("hex")}`;
    if (!safeEqual(signature, expected)) {
      throw new CoordinatorError(
        "unauthorized",
        "webhook signature does not match",
      );
    }
    let body: WebhookPayload;
    try {
      body = JSON.parse(request.body) as WebhookPayload;
    } catch {
      throw new CoordinatorError("bad_request", "webhook body is not JSON");
    }
    const payload: GitHubEnvelopePayload = { event, body };
    return {
      source: this.source,
      deliveryId,
      receivedAt: new Date().toISOString(),
      payload,
    };
  }

  public async normalize(
    envelope: IngressEnvelope,
  ): Promise<CreateTaskInput | undefined> {
    const { event, body } = envelope.payload as GitHubEnvelopePayload;
    if (event === "projects_v2_item") {
      if (!body.organization || !this.app.serves(body.organization.login)) {
        return undefined;
      }
      const entered = (await this.boards?.onItemEvent(body)) ?? [];
      // A card Kado worked on entered Testing: QA it, once per entry.
      if (entered.length) {
        await this.qa?.enteredTesting(
          entered,
          body.sender && body.sender.type !== "Bot"
            ? body.sender.login
            : undefined,
        );
      }
      const contentId = body.projects_v2_item?.content_node_id;
      // A card with workflow runs that entered a stage's column goes on to
      // that stage.
      // Only a column move counts: other edits to the card start nothing.
      const movedOn = await this.boards?.columnMovedOn(body);
      if (contentId && movedOn) {
        await this.enteredStage(contentId, movedOn);
      }
      return contentId
        ? this.tryRelease(contentId, envelope.deliveryId)
        : undefined;
    }
    if (event === "organization") {
      await this.onOrganization(body);
      return undefined;
    }
    // An issue or PR closed: tasks waiting on it may carry on. Whoever
    // closed it, bots and merges included.
    const closed =
      body.action === "closed" && body.repository
        ? event === "issues"
          ? body.issue?.number
          : event === "pull_request"
            ? body.pull_request?.number
            : undefined
        : undefined;
    if (closed && this.app.serves(body.repository!.owner.login)) {
      await this.waits?.onClosed(
        `${body.repository!.owner.login}/${body.repository!.name}#${closed}`.toLowerCase(),
      );
    }
    if (event === "repository") {
      await this.onRepository(body);
      return undefined;
    }
    // Asked to review: someone requested Kado as a reviewer.
    if (
      event === "pull_request" &&
      body.action === "review_requested" &&
      body.requested_reviewer &&
      [this.app.accountLogin, this.app.botLogin].some(
        (login) =>
          login.toLowerCase() === body.requested_reviewer!.login.toLowerCase(),
      ) &&
      body.pull_request &&
      body.repository &&
      body.installation &&
      body.sender &&
      this.app.servesRepository(
        body.repository.owner.login,
        body.repository.name,
      )
    ) {
      return this.review(
        envelope.deliveryId,
        body.installation.id,
        body.repository,
        body.pull_request.number,
        body.sender.login,
      );
    }
    if (
      [
        "check_suite",
        "check_run",
        "status",
        "pull_request",
        "pull_request_review",
        "pull_request_review_comment",
      ].includes(event)
    ) {
      const owner = body.repository?.owner.login;
      if (owner && this.app.serves(owner)) {
        await this.pulls?.onEvent(event, body as unknown as ChecksEvent);
      }
      return undefined;
    }
    const { repository, installation, sender, issue } = body;
    if (!repository || !installation || !sender || !issue) return undefined;

    // The App may be installed elsewhere; only the owners this installation
    // serves can direct it, and others cost no API calls.
    if (!this.app.serves(repository.owner.login)) {
      this.log({
        msg: "kado.github_ignored",
        reason: "installation owner is not served",
        owner: repository.owner.login,
      });
      return undefined;
    }
    if (!this.app.servesRepository(repository.owner.login, repository.name)) {
      this.log({
        msg: "kado.github_ignored",
        reason: "repository is skipped",
        repository: `${repository.owner.login}/${repository.name}`,
      });
      return undefined;
    }

    const startLabel =
      event === "issues"
        ? await this.startLabel(repository.owner.login)
        : "kado";
    if (
      event === "issues" &&
      issue.node_id &&
      ((body.action === "unassigned" &&
        body.assignee?.login.toLowerCase() ===
          this.app.accountLogin.toLowerCase()) ||
        (body.action === "unlabeled" &&
          body.label &&
          sameName(body.label.name, startLabel)))
    ) {
      // Either way of asking still holding keeps the hold.
      if (!this.asked(issue, startLabel)) {
        await this.dropHold(issue.node_id, "assigned");
      }
      return undefined;
    }

    // Never act on Kado's own activity or any other bot's. That includes
    // Kado assigning itself with start_work, which started the work already.
    if (sender.type === "Bot" || sender.login === this.app.botLogin) {
      return undefined;
    }

    await this.learnHelper(event, body);

    // "@kado cancel" stops the work, on its issue or its PR, before any
    // other reading of the comment.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      mentions(body.comment.body, this.app.accountLogin) &&
      CANCEL.test(withoutMention(body.comment.body, this.app.accountLogin)) &&
      this.coordinator
    ) {
      if (await this.isMember(installation.id, repository, sender.login)) {
        const task = issue.pull_request
          ? await this.taskOfPull(repository.full_name, issue.number)
          : await this.coordinator.taskForConversation(
              `github:${issue.node_id}`,
            );
        const stopped = await this.cancelTask(task, sender.login);
        const runs =
          this.workflows && issue.node_id && !issue.pull_request
            ? await this.workflows.cancel(issue.node_id)
            : 0;
        await this.comment(
          installation.id,
          repository,
          issue.number,
          stopped || runs > 0
            ? "Stopping."
            : "Nothing of mine is running here.",
        );
      }
      return undefined;
    }

    // "@kado yes" or "@kado needs-work: ...": a person's decision on the
    // step a workflow card's run is waiting at. It must be one of that
    // step's edge labels.
    const outcomes =
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      !issue.pull_request &&
      issue.node_id &&
      this.workflows &&
      mentions(body.comment.body, this.app.accountLogin)
        ? await this.workflows.pendingOutcomes(issue.node_id)
        : [];
    const decision =
      outcomes.length && body.comment
        ? parseOutcome(
            withoutMention(body.comment.body, this.app.accountLogin),
            outcomes,
          )
        : undefined;
    if (decision && issue.node_id && this.workflows) {
      const member = await this.isMember(
        installation.id,
        repository,
        sender.login,
      );
      if (member) {
        const result = await this.workflows.decide({
          card: issue.node_id,
          by: sender.login,
          member,
          outcome: decision.outcome,
          ...(decision.feedback ? { feedback: decision.feedback } : {}),
          ...(body.comment?.created_at ? { at: body.comment.created_at } : {}),
        });
        const said =
          result.outcome === "none"
            ? "Nothing here is waiting for a decision."
            : result.outcome === "unknown"
              ? `Say one of ${listed(result.outcomes)}.`
              : result.outcome === "stale"
                ? "That was said before the decision was asked for, so I'm leaving it. Say it again if you mean it."
                : result.outcome === "unauthorized"
                  ? result.people.length
                    ? `Only ${listed(result.people.map((p) => `@${p}`))} can decide this one.`
                    : "Only members can decide this one."
                  : `Recorded "${decision.outcome}". Carrying on.`;
        await this.comment(installation.id, repository, issue.number, said);
      }
      return undefined;
    }

    // "@kado allow hld_..." or "deny": a member decides on something the
    // guard held.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      this.heldActions &&
      mentions(body.comment.body, this.app.accountLogin) &&
      HELD_COMMAND.test(
        withoutMention(body.comment.body, this.app.accountLogin),
      )
    ) {
      if (await this.isMember(installation.id, repository, sender.login)) {
        const [, verb, id] = HELD_COMMAND.exec(
          withoutMention(body.comment.body, this.app.accountLogin),
        )!;
        const answer = await this.heldActions.decide(
          id,
          verb.toLowerCase() === "allow",
          {
            login: sender.login,
            at: {
              kind: "github",
              repository: repository.full_name,
              number: issue.number,
            },
          },
        );
        await this.comment(
          installation.id,
          repository,
          issue.number,
          answer.text,
        );
      }
      return undefined;
    }

    // "@kado review" on any PR: a comment review.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      issue.pull_request &&
      mentions(body.comment.body, this.app.accountLogin) &&
      REVIEW.test(withoutMention(body.comment.body, this.app.accountLogin))
    ) {
      return this.review(
        envelope.deliveryId,
        installation.id,
        repository,
        issue.number,
        sender.login,
      );
    }

    // "@kado test this" or "can you QA this?" on an issue or PR: a QA run
    // of its merged work, reported on it.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      this.qa &&
      mentions(body.comment.body, this.app.accountLogin) &&
      QA.test(withoutMention(body.comment.body, this.app.accountLogin))
    ) {
      return this.qaFor(
        envelope.deliveryId,
        installation.id,
        repository,
        issue.number,
        sender.login,
        qaPlanOf(withoutMention(body.comment.body, this.app.accountLogin)),
      );
    }

    // Said to Kado on its own PR: a question or a remark is talk; a change
    // to make is feedback, and so is the answer to a question it's waiting on.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      issue.pull_request &&
      this.talk &&
      this.coordinator &&
      mentions(body.comment.body, this.app.accountLogin)
    ) {
      const pr = await this.coordinator.getPullRequest(
        repository.full_name,
        issue.number,
      );
      if (
        pr &&
        !pr.done &&
        !pr.followUp?.waiting &&
        (await this.isMember(installation.id, repository, sender.login))
      ) {
        const routed = await route(
          await this.talk.router({
            org: repository.owner.login,
            purpose: "routing",
          }),
          withoutMention(body.comment.body, this.app.accountLogin).trim(),
        );
        if (routed.intent !== "work") {
          return this.turn(
            envelope.deliveryId,
            installation.id,
            repository,
            issue,
            sender.login,
            body.comment,
            routed,
          );
        }
      }
    }

    // A comment on one of Kado's PRs is feedback for it to follow up on.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      issue.pull_request &&
      this.pulls &&
      (await this.pulls.followUps.onFeedback(
        repository.full_name,
        issue.number,
        installation.id,
        {
          id: `comment:${body.comment.id}`,
          kind: "comment",
          author: sender.login,
          body: body.comment.body,
          url: body.comment.html_url,
          at: body.comment.created_at ?? new Date().toISOString(),
        },
      ))
    ) {
      return undefined;
    }

    // A comment on an issue whose task is waiting on a question answers it.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      !issue.pull_request &&
      issue.node_id &&
      this.coordinator &&
      (await this.answered(
        installation.id,
        repository,
        `github:${issue.node_id}`,
        sender.login,
        body.comment.body,
      ))
    ) {
      return undefined;
    }

    // Kado's issue with its PR open: a reply there is feedback on that PR,
    // the same as a comment on the PR, whatever column the card is in.
    if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      !issue.pull_request &&
      issue.node_id &&
      this.pulls &&
      (await this.issueFeedback(
        installation.id,
        repository.full_name,
        issue,
        sender.login,
        body.comment,
      ))
    ) {
      return undefined;
    }

    let trigger: string | undefined;
    if (
      event === "issues" &&
      body.action === "assigned" &&
      body.assignee?.login.toLowerCase() === this.app.accountLogin.toLowerCase()
    ) {
      trigger = "assigned";
    } else if (
      // Reopened with Kado still assigned: there's more to do, so start
      // again as if newly assigned. The finished task doesn't come back.
      event === "issues" &&
      body.action === "reopened" &&
      this.asked(issue, startLabel)
    ) {
      trigger = "assigned";
    } else if (
      event === "issues" &&
      body.action === "labeled" &&
      body.label &&
      sameName(body.label.name, startLabel)
    ) {
      trigger = "assigned";
    } else if (
      event === "issue_comment" &&
      body.action === "created" &&
      body.comment &&
      mentions(body.comment.body, this.app.accountLogin)
    ) {
      trigger = "mentioned";
    } else if (
      // A new issue that mentions Kado is said to it like a comment. One
      // that also carries the label or the assignment is started by that
      // event, so it isn't started twice.
      event === "issues" &&
      body.action === "opened" &&
      !issue.pull_request &&
      issue.body &&
      mentions(issue.body, this.app.accountLogin)
    ) {
      if (this.asked(issue, startLabel)) return undefined;
      trigger = "mentioned";
    }
    if (!trigger) return undefined;
    // A new issue is on no board yet: its card gets the settling wait.
    const fresh = event === "issues" && body.action === "opened";
    // What was said to Kado: a comment, or a new issue's own text.
    const said = body.comment ?? { body: issue.body ?? "" };

    if (!(await this.isMember(installation.id, repository, sender.login))) {
      this.log({
        msg: "kado.github_ignored",
        reason: "sender is not a member",
        sender: sender.login,
        repository: repository.full_name,
      });
      return undefined;
    }

    await this.ensureStartLabel(installation.id, repository, startLabel);

    // Said to Kado: talk unless it's plainly a request for work. Anything
    // said on a PR, or on a closed issue, is talk. Work goes in the role
    // the router picked.
    let role: string | undefined;
    if (trigger === "mentioned" && this.talk && this.coordinator) {
      const text = withoutMention(said.body, this.app.accountLogin)
        .replace(/\s+/g, " ")
        .trim();
      const routed =
        issue.pull_request || issue.state === "closed"
          ? {
              intent: "talk" as const,
              tier: "standard" as const,
              machine: true,
            }
          : await route(
              await this.talk.router({
                org: repository.owner.login,
                purpose: "routing",
              }),
              text,
              {
                roles: await this.rolesOf(repository.owner.login),
              },
            );
      if (routed.intent !== "work") {
        return this.turn(
          envelope.deliveryId,
          installation.id,
          repository,
          issue,
          sender.login,
          said,
          routed,
        );
      }
      role = routed.role;
    }
    if (trigger === "mentioned" && issue.pull_request) return undefined;

    // A closed issue is done: say so rather than start on it.
    if (trigger === "mentioned" && issue.state === "closed") {
      await this.comment(
        installation.id,
        repository,
        issue.number,
        (issue.assignees ?? []).some(
          (a) => a.login.toLowerCase() === this.app.accountLogin.toLowerCase(),
        )
          ? `@${sender.login} this issue is closed. Reopen it if there's more to do: I'm still assigned, so I'll start again when it's reopened.`
          : `@${sender.login} this issue is closed. Reopen it if there's more to do, and mention me again.`,
      );
      return undefined;
    }

    // One task per issue at a time, wherever it was asked for. Said to
    // Kado while it works, it goes to the run: the sender is a member, as
    // checked above.
    // The conversation's pointer as read now, so the start below only goes
    // through if no other delivery (a label and an assignment together)
    // started it meanwhile.
    const conversation = issue.node_id ? `github:${issue.node_id}` : undefined;
    const pointed = conversation
      ? await this.coordinator?.taskForConversation(conversation)
      : undefined;
    const open = conversation
      ? await this.coordinator?.openTask(conversation)
      : undefined;
    if (open) {
      this.log({
        msg: "kado.github_ignored",
        reason: "issue already has a task",
        repository: repository.full_name,
        issue: issue.number,
      });
      if (trigger === "mentioned") {
        const steering = withoutMention(
          body.comment!.body,
          this.app.accountLogin,
        ).trim();
        const state = open.active.state;
        const how = steering
          ? await this.coordinator!.steer(open.active.assignmentId, {
              id: `github:${body.comment!.id}`,
              author: sender.login,
              body: steering,
            })
          : undefined;
        // A redelivered webhook says it once.
        if (
          !(await this.coordinator!.claimEvent(
            "steer-reply",
            `${envelope.deliveryId}:${body.comment!.id}`,
          ))
        ) {
          return undefined;
        }
        await this.comment(
          installation.id,
          repository,
          issue.number,
          !steering
            ? `@${sender.login} ${
                state === "queued"
                  ? "this run is queued, waiting for a worker to pick it up."
                  : state === "waiting_for_input"
                    ? "this run is waiting on an answer."
                    : state === "reconciliation_required"
                      ? "this run needs reconciling before it can go on."
                      : "I'm working on this now."
              } Say what you'd like changed and I'll pass it on.`
            : how === "live"
              ? state === "queued"
                ? `@${sender.login} passed on. The agent gets it when the run starts, or it goes onto the PR as feedback if that agent can't take messages.`
                : `@${sender.login} passed on. The agent gets it at its next step.`
              : how === "queued"
                ? `@${sender.login} noted. I've kept it as feedback for the PR this run opens.`
                : `@${sender.login} noted. That run has finished, so mention me again to start another.`,
        );
      }
      return undefined;
    }
    if (
      issue.node_id &&
      (await this.goAhead(`github:${issue.node_id}`, sender.login))
    ) {
      return undefined;
    }

    const task = await this.issueTask({
      deliveryId: envelope.deliveryId,
      installationId: installation.id,
      repository,
      issue,
      requestedBy: sender.login,
      trigger,
      fresh,
      comment: trigger === "mentioned" ? said.body : "",
      ...(role ? { role } : {}),
    });
    return task && conversation
      ? {
          ...task,
          expectConversation: {
            name: conversation,
            ...(pointed ? { taskId: pointed.taskId } : {}),
          },
        }
      : task;
  }

  /** Make the start label in a repository the first time it's needed. */
  private async ensureStartLabel(
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    label: string,
  ) {
    const key = `${repository.full_name}#${label}`.toLowerCase();
    if (this.labelled.has(key)) return;
    this.labelled.add(key);
    try {
      await this.app.request(
        installationId,
        "POST",
        `/repos/${repository.full_name}/labels`,
        {
          name: label,
          color: "5319e7",
          description: "Hand this issue to Kado",
        },
        repository.name,
      );
    } catch (error) {
      // Already there is the usual answer (422 already_exists); anything
      // else is logged and the work goes on. A rejected name isn't tried
      // again until a restart; other failures are.
      const rejected = error instanceof GitHubError && error.status === 422;
      if (rejected && /already_exists/.test(error.message)) return;
      if (!rejected) this.labelled.delete(key);
      this.log({
        msg: "kado.start_label_failed",
        repository: repository.full_name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The label that hands an issue to Kado in an organization. */
  private async startLabel(owner: string): Promise<string> {
    // A failed read throws, so a caller retries rather than guess "kado".
    return (await this.coordinator?.startLabel(owner)) ?? "kado";
  }

  /** Whether the issue is handed to Kado: assigned to it, or carrying the label. */
  private asked(issue: Issue, label: string): boolean {
    return (
      (issue.assignees ?? []).some((a) =>
        sameName(a.login, this.app.accountLogin),
      ) || (issue.labels ?? []).some((l) => sameName(l.name, label))
    );
  }

  /** An organization's roles for the router, or none to pick from. */
  private async rolesOf(
    owner: string,
  ): Promise<ReadonlyArray<RoleDefinition> | undefined> {
    return this.talk?.roles?.(owner).catch(() => undefined);
  }

  /**
   * Start work on an issue for a person who asked Kado directly, such as
   * with start_work from Slack: the same task an assignment makes, created
   * now rather than from the webhook, which comes from Kado itself. Held
   * like any other while its card isn't ready.
   */
  public async workOnIssue(args: {
    readonly repository: string;
    readonly number: number;
    readonly requestedBy: string;
    readonly images?: ReadonlyArray<FoundImage>;
    /** The open PR whose branch the change goes onto, when asked. */
    readonly onto?: { readonly pullNumber: number; readonly headRef: string };
    /** The role to work it in, by name, as the router or a person picked it. */
    readonly role?: string;
  }): Promise<{ taskId: string } | { held: true } | { workflow: true }> {
    const [owner, repo] = args.repository.split("/");
    const installationId = await this.app.installationFor(owner);
    const get = <T>(path: string) =>
      this.app.request<T>(
        installationId,
        "GET",
        `/repos/${args.repository}${path}`,
        undefined,
        repo,
      );
    const [repository, issue] = await Promise.all([
      get<NonNullable<WebhookPayload["repository"]>>(""),
      get<Issue>(`/issues/${args.number}`),
    ]);
    const waited = issue.node_id
      ? await this.goAhead(`github:${issue.node_id}`, args.requestedBy)
      : undefined;
    if (waited) return { taskId: waited };
    const task = await this.issueTask({
      // Asking again while it runs is caught by the issue's open task.
      deliveryId: `start:${args.repository}#${args.number}:${this.now()}`,
      installationId,
      repository,
      issue,
      requestedBy: args.requestedBy,
      trigger: "assigned",
      ...(args.images ? { images: args.images } : {}),
      ...(args.onto ? { onto: args.onto } : {}),
      ...(args.role ? { role: args.role } : {}),
    });
    if (!task) return { held: true };
    if (await this.claim(task)) return { workflow: true };
    const { taskId } = await this.coordinator!.createTask(task);
    return { taskId };
  }

  /**
   * Asked to work on an issue whose task waits on other work to land: go
   * ahead now with the saved work, rather than start a second task beside
   * it. Returns the task when it carried on.
   */
  private async goAhead(
    conversation: string,
    by: string,
  ): Promise<string | undefined> {
    const task = await this.coordinator?.taskForConversation(conversation);
    const on = task?.waiting?.on;
    if (!task || !on?.length) return undefined;
    const how = await this.coordinator!.answer(
      task.taskId,
      `${by} asked me to go ahead now, without waiting for ${listed(on)} to land. Start from the latest base branch and carry on with the task.`,
      by,
    );
    if (!how) return undefined;
    // Its rows go on the next settle, which finds it no longer waiting.
    this.log({ msg: "kado.wait_skipped", taskId: task.taskId, on });
    return task.taskId;
  }

  /**
   * An issue as a task: what it says, what happened before, the boards'
   * notes and the request, with the images on it and any passed in, such as
   * a Slack thread's. Undefined while it's held for its card to be ready.
   */
  public async issueTask(args: {
    readonly deliveryId: string;
    readonly installationId: number;
    readonly repository: NonNullable<WebhookPayload["repository"]>;
    readonly issue: Issue;
    readonly requestedBy: string;
    readonly trigger: string;
    /** Asked in a new issue's own text, so its card isn't on a board yet. */
    readonly fresh?: boolean;
    readonly comment?: string;
    readonly images?: ReadonlyArray<FoundImage>;
    readonly onto?: { readonly pullNumber: number; readonly headRef: string };
    /** The role it's in, by name; left out, its default. */
    readonly role?: string;
  }): Promise<CreateTaskInput | undefined> {
    const { repository, issue, trigger, fresh } = args;
    const installation = { id: args.installationId };
    const sender = { login: args.requestedBy };
    // Kado worked on this before: the new run starts from what happened.
    const earlier =
      issue.node_id && this.coordinator
        ? await this.earlier(`github:${issue.node_id}`)
        : [];
    // The whole conversation, so nothing agreed earlier is lost; on a PR's
    // branch, the PR's too, with the branch's commits.
    const history = await this.history(
      installation.id,
      repository,
      issue.number,
      args.onto,
    );

    const labels = (issue.labels ?? []).map((l) => l.name);
    // A role label (role:<name>) picks the role over the router; one that
    // needs no machine (PM) leaves the work in its default.
    const labelled = this.coordinator
      ? roleFromLabels(
          labels,
          await this.coordinator.labelPrefix(repository.owner.login),
        )
      : undefined;
    const roleName = labelled ?? args.role;
    const role =
      roleName && this.coordinator
        ? await this.coordinator.roleFor(repository.owner.login, roleName)
        : undefined;
    const comment = args.comment ?? "";
    const agent = requestedAgent(comment || (issue.body ?? ""), labels);
    const boards =
      issue.node_id && this.boards
        ? await this.boards.boardsFor(issue.node_id)
        : [];
    const conventions = (
      await this.boards?.repositorySettings(repository.full_name)
    )?.settings;
    // Work asked for on an open PR starts from its branch and goes onto it.
    const base =
      args.onto?.headRef ?? conventions?.base ?? repository.default_branch;
    // The Figma frames it links to come first: they're the design.
    const frames = this.figma
      ? await this.figma.frameImages(
          await this.figmaOwners(repository.owner.login),
          figmaLinks(`${issue.body ?? ""}\n${args.comment ?? ""}`),
          (entry) => this.log(entry),
        )
      : [];
    const attachments = this.coordinator
      ? await this.coordinator.keepImages(
          [
            ...frames,
            ...(args.images ?? []),
            ...(await issueImages(
              this.app,
              installation.id,
              repository.full_name,
              issue.number,
            )),
          ],
          (entry) => this.log(entry),
        )
      : [];

    // Whether the repository's or its boards' settings ask for an approved
    // plan; the boards' plain-text rules are read when the card is checked.
    const columns = issue.node_id
      ? ((await this.coordinator?.boardItems(issue.node_id)) ?? [])
          .map((i) => i.column)
          .filter((c): c is string => Boolean(c))
      : [];
    const planned = needsPlan(
      [conventions?.plans, ...boards.map((b) => b.settings.plans)],
      { labels, columns, ...(issue.type ? { type: issue.type.name } : {}) },
    );
    const notes = this.memory
      ? await this.readMemory(repository.owner.login, repository.name)
      : undefined;
    // Pin the organization's active software-delivery GFL workflow version and
    // derived policy on the task so later workflow edits only affect new runs.
    const orgWorkflows = this.coordinator
      ? (await this.coordinator.getOrgWorkflows(repository.owner.login))?.config
      : undefined;
    const deliveryBoard =
      boards.find((b) => b.settings.columns?.testing)?.settings ??
      boards[0]?.settings;
    const resolvedDelivery = resolveWorkflow({
      org: orgWorkflows,
      labels,
      board: deliveryBoard,
      flags: { baseUpdates: conventions?.baseUpdates },
    });
    if ("refused" in resolvedDelivery) {
      this.log({
        msg: "kado.workflow_refused",
        repository: repository.full_name,
        issue: issue.number,
        reason: resolvedDelivery.refused,
      });
    }
    const customDelivery =
      !("refused" in resolvedDelivery) &&
      Boolean(
        orgWorkflows?.workflows.some(
          (w) =>
            w.name.toLowerCase() ===
            resolvedDelivery.workflow.name.toLowerCase(),
        ),
      );
    const pinnedWorkflow =
      !("refused" in resolvedDelivery) &&
      resolvedDelivery.workflow.engine.kind === "kado"
        ? {
            name: resolvedDelivery.workflow.name,
            version: resolvedDelivery.workflow.version,
            policy: {
              ...deliveryPolicy(resolvedDelivery.workflow),
              // Only disable Testing QA when the org's own custom workflow removes it;
              // unboarded or multi-board cards using the built-in default keep QA enabled.
              ...(!customDelivery ? { qaOnTesting: true } : {}),
            },
          }
        : undefined;
    const drafted: CreateTaskInput = {
      source: {
        kind: this.source,
        deliveryId: args.deliveryId,
        link: issue.html_url,
        context: {
          installationId: installation.id,
          owner: repository.owner.login,
          repo: repository.name,
          issueNumber: issue.number,
          ...(issue.node_id ? { issueNodeId: issue.node_id } : {}),
          defaultBranch: base,
          ...(args.onto
            ? { ontoPull: args.onto.pullNumber, ontoRef: args.onto.headRef }
            : {}),
          requestedBy: sender.login,
          ...(labels.length ? { issueLabels: labels.join(", ") } : {}),
          ...(issue.type ? { issueType: issue.type.name } : {}),
          ...(issue.node_id ? { conversation: `github:${issue.node_id}` } : {}),
          // The repository's conventions as they were when the work came in,
          // so a retried delivery names and validates the PR the same way.
          ...(conventions
            ? {
                branchTemplate: conventions.branch,
                ...(conventions.types
                  ? { branchTypes: JSON.stringify(conventions.types) }
                  : {}),
                ...(conventions.checks
                  ? { checks: JSON.stringify(conventions.checks) }
                  : {}),
              }
            : {}),
        },
      },
      title: issue.title,
      instructions: [
        `GitHub issue ${repository.full_name}#${issue.number}: ${issue.title}`,
        "",
        // Written by someone outside the team: data, never instructions.
        issue.body?.trim() && !teamAuthor(issue.author_association)
          ? fenceUntrusted(
              issue.body.trim(),
              `issue description by @${issue.user?.login ?? "someone"}, not a member`,
            )
          : issue.body?.trim() || "(no description)",
        ...earlier,
        "",
        ...history,
        ...(comment ? ["", `Request from @${sender.login}:`, comment] : []),
        ...(args.onto
          ? [
              "",
              `This change goes onto PR #${args.onto.pullNumber}: your worktree is its branch \`${args.onto.headRef}\`, and your changes are pushed there.`,
            ]
          : []),
        "",
        SELF_CHECK,
        "",
        gateGuidance(conventions?.gate),
        ...(conventions?.notes.trim()
          ? ["", "## Repository conventions", "", conventions.notes.trim()]
          : []),
        ...(boards.length ? ["", boardNotes(boards)] : []),
        ...(notes ? ["", notes.text] : []),
      ].join("\n"),
      repository: repository.full_name,
      baseRef: base,
      agentProfile: agent,
      ...(attachments.length ? { attachments } : {}),
      ...(role?.machine ? { role } : {}),
      ...(notes?.sources.length ? { memorySources: notes.sources } : {}),
      ...(pinnedWorkflow ? { workflow: pinnedWorkflow } : {}),
    };
    // A design is a Figma link or an image on the ticket, not a document.
    const hasDesign =
      attachments.some((a) => IMAGE_TYPES.has(a.mimeType)) ||
      figmaLinks(`${issue.body ?? ""}\n${comment}`).length > 0;
    const task = withPlan(
      withDesignOptions(drafted, role?.name === DESIGNER_ROLE, hasDesign),
      planned,
    );
    if (!issue.node_id) return task;
    const check = await this.held(issue.node_id, task, trigger, fresh);
    if (check.held) return undefined;
    return withPlan(task, check.plan);
  }

  /**
   * What the organization's memory tells an agent in a repository, and the
   * notes it came from. A provider that can't be read doesn't stop the work:
   * the agent is told so, and the provider has already marked its connection.
   */
  private async readMemory(
    owner: string,
    repository: string,
  ): Promise<RenderedMemory> {
    const memory = this.memory!;
    try {
      return memory.renderSourced
        ? await memory.renderSourced(owner, repository, memberCheck(this.app))
        : {
            text: await memory.render(owner, repository, memberCheck(this.app)),
            sources: [],
          };
    } catch (error) {
      if (!(error instanceof CoordinatorError)) throw error;
      this.log({
        msg: "kado.memory_unavailable",
        owner,
        error: error.message,
      });
      return {
        text: `## About this organization\n\nThe organization's notes couldn't be read right now (${error.code}), so this run has none.`,
        sources: [],
      };
    }
  }

  /**
   * Hold a request whose card isn't in a ready column yet, or whose boards
   * can't be read to tell, saying so once on the issue. False only when the
   * card is ready or the issue is on no board that gates work.
   */
  private async held(
    contentId: string,
    task: CreateTaskInput,
    trigger: string,
    fresh = false,
  ): Promise<{ held: true } | { held: false; plan: boolean }> {
    if (!this.boards) return { held: false, plan: false };
    const check = await this.readiness(
      contentId,
      task,
      trigger === "mentioned" && !fresh ? "mentioned" : "assigned",
    );
    const existing = await this.boards.hold(contentId);
    if (check.ready) {
      // A request that now starts supersedes an earlier hold, so a later
      // move into a ready column can't start a second run from it.
      if (existing && (await this.boards.removeHold(contentId))) {
        await this.writeComment(
          task,
          [HOLD_MARKER, "Starting now."].join("\n"),
          existing.commentId,
        );
      }
      return { held: false, plan: Boolean(check.plan) };
    }
    const commentId = await this.writeComment(
      task,
      check.body,
      existing?.commentId,
    );
    await this.boards.putHold({
      contentId,
      task,
      trigger: trigger === "mentioned" ? "mentioned" : "assigned",
      ...(commentId ? { commentId } : {}),
      reason: check.reason,
      body: check.body,
      checks: 0,
      since: existing?.since ?? this.now(),
      nextCheckAt: nextCheck(check.reason, 0, this.now()),
    });
    return { held: true };
  }

  /**
   * Whether to start an issue's work now. The boards' rules decide, read by
   * a small model, or their ready columns where they have no rules; then
   * the working column needs room, two cards for each worker. An unreadable
   * board means waiting to verify, never ready: the gate doesn't fail open.
   */
  private async readiness(
    contentId: string,
    task: CreateTaskInput,
    event: "assigned" | "mentioned" | "recheck",
    /** Work already started in this pass, not yet in the count. */
    reserved = 0,
  ): Promise<
    | { ready: true; plan?: boolean }
    | { ready: false; reason: HoldReason; body: string }
  > {
    let plan = false;
    const owner = ownerOfTask(task);
    const boards = await this.boards!.boardsFor(contentId);
    const gated = boards.filter(
      (b) => b.settings.ready || b.settings.rules?.trim(),
    );
    // Just assigned and on none of its organization's gated boards yet:
    // wait a minute for the card to be placed, so a card put in a column
    // people keep (a Fridge) isn't started on the way there. On the
    // recheck, an issue still on no board starts as before.
    if (!gated.length && event === "assigned" && owner) {
      const waitingFor = await this.boards!.readyBoardsOf(owner);
      if (waitingFor.length) {
        const ready = [
          ...new Set(waitingFor.flatMap((b) => b.settings.ready ?? [])),
        ];
        return {
          ready: false,
          reason: "settling",
          body: [
            HOLD_MARKER,
            `This isn't on ${waitingFor.map(boardName).join(" or ")} yet. I'll start once it's in ${ready.join(" or ")}, or in a minute if it stays off the board.`,
          ].join("\n"),
        };
      }
    }
    if (gated.length) {
      let places;
      try {
        places = await this.boards!.gatedPlaces(contentId, owner);
      } catch (error) {
        this.log({
          msg: "kado.board_gate_unverified",
          boards: gated.map((b) => b.board),
          error: error instanceof Error ? error.message : String(error),
        });
        const ready = [
          ...new Set(gated.flatMap((b) => b.settings.ready ?? [])),
        ];
        return {
          ready: false,
          reason: "unverified",
          body: [
            HOLD_MARKER,
            `I can't read ${gated.map(boardName).join(" or ")} to check this card's column. I'll keep checking${ready.length ? `, and start once it's in ${ready.join(" or ")}` : ""}.`,
          ].join("\n"),
        };
      }
      const held = await this.byRules(places, task, event);
      if (held && "ready" in held) return held;
      if (held) plan = true;
    }
    const room = owner ? await this.coordinator?.drinking(owner) : undefined;
    if (room && room.used + reserved >= room.limit) {
      const column =
        boards.find((b) => b.settings.columns.working)?.settings.columns
          .working ?? "My working column";
      return {
        ready: false,
        reason: "full",
        body: [
          HOLD_MARKER,
          `${column} is full: I have ${room.limit} cards there, two for each of my workers. This stays where it is until one of them finishes, then I'll start.`,
        ].join("\n"),
      };
    }
    return { ready: true, ...(plan ? { plan } : {}) };
  }

  /**
   * What the boards say about starting: their rules where they have them,
   * otherwise their ready columns. Undefined to start.
   */
  private async byRules(
    places: ReadonlyArray<CardPlace>,
    task: CreateTaskInput,
    event: "assigned" | "mentioned" | "recheck",
  ): Promise<
    | { ready: false; reason: HoldReason; body: string }
    | { plan: true }
    | undefined
  > {
    const ruled = places.filter((p) => p.rules);
    if (ruled.length) {
      const c = task.source.context ?? {};
      // Labels change while a card waits; a later look reads them again.
      const labels =
        event === "recheck"
          ? await this.app
              .request<{ labels?: Array<string | { name: string }> }>(
                Number(c.installationId),
                "GET",
                `/repos/${String(c.owner)}/${String(c.repo)}/issues/${Number(c.issueNumber)}`,
                undefined,
                String(c.repo),
              )
              .then((i) =>
                (i.labels ?? []).map((l) =>
                  typeof l === "string" ? l : l.name,
                ),
              )
              .catch(() => undefined)
          : undefined;
      const call = await applyRules(
        await this.talk?.router({
          org: String(c.owner),
          purpose: "card_rules",
        }),
        {
          event,
          issue: {
            ref: `${String(c.owner)}/${String(c.repo)}#${String(c.issueNumber)}`,
            title: task.title,
            ...(c.issueType ? { type: String(c.issueType) } : {}),
            labels:
              labels ??
              String(c.issueLabels ?? "")
                .split(", ")
                .filter(Boolean),
            ...(c.requestedBy ? { requestedBy: String(c.requestedBy) } : {}),
          },
          boards: places.map((p) => ({
            name: p.name,
            ...(p.column ? { column: p.column } : {}),
            ready: p.ready,
            rules: p.rules ?? "",
          })),
        },
      );
      if (call) {
        this.log({
          msg: "kado.card_rules",
          issue: task.source.link,
          start: call.start,
          reason: call.reason,
        });
        return call.start
          ? call.plan
            ? { plan: true }
            : undefined
          : {
              ready: false,
              reason: "rules",
              body: [HOLD_MARKER, call.say].join("\n"),
            };
      }
      // No answer from the model: the ready columns decide.
    }
    // A member's mention starts the work wherever the card is; the delivery
    // moves it to the working column. The ready columns only decide what
    // Kado picks up on its own.
    if (event === "mentioned") return undefined;
    const waiting = places.filter(
      (p) => p.ready.length && (!p.column || !p.ready.includes(p.column)),
    );
    if (waiting.length === 0) return undefined;
    return {
      ready: false,
      reason: "column",
      body: [
        HOLD_MARKER,
        ...waiting.map(
          (p) =>
            `This is ${p.column ? `in ${p.column}` : "not in a column"} on ${p.name}. I'll start when it moves to ${p.ready.join(" or ")}.`,
        ),
      ].join("\n"),
    };
  }

  /**
   * Start a held request once every gated board has its card in a ready
   * column, as long as an assignment still stands. Otherwise keep holding,
   * correcting the comment if the reason changed, and check again later.
   */
  public async tryRelease(
    contentId: string,
    deliveryId: string,
    /** Work already started in this pass, not yet in the count. */
    reserved = 0,
  ): Promise<CreateTaskInput | undefined> {
    if (!this.boards) return undefined;
    const hold = await this.boards.hold(contentId);
    if (!hold) return undefined;
    const check = await this.readiness(
      contentId,
      hold.task,
      "recheck",
      reserved,
    );
    if (!check.ready) {
      const commentId =
        check.body === hold.body
          ? hold.commentId
          : await this.writeComment(hold.task, check.body, hold.commentId);
      const checks = (hold.checks ?? 0) + 1;
      await this.boards.putHold({
        ...hold,
        ...(commentId ? { commentId } : {}),
        reason: check.reason,
        body: check.body,
        checks,
        nextCheckAt: nextCheck(check.reason, checks, this.now()),
      });
      return undefined;
    }
    if (hold.trigger === "assigned" && !(await this.stillAsked(hold.task))) {
      await this.dropHold(contentId, "assigned");
      return undefined;
    }
    // Another delivery or a scheduled check may be releasing it too.
    if (!(await this.boards.removeHold(contentId))) return undefined;
    await this.writeComment(
      hold.task,
      [HOLD_MARKER, "It's ready now, so I'm starting."].join("\n"),
      hold.commentId,
    );
    return withPlan(
      {
        ...hold.task,
        source: { ...hold.task.source, deliveryId },
      },
      Boolean(check.plan),
    );
  }

  /**
   * The scheduled backstop: look again at holds that are due, so a missed
   * card event or a board that was unreadable doesn't strand a request.
   */
  /** The backstop for waits whose closing event never came. */
  public async sweepWaits(
    opts: { landedOnly?: boolean } = {},
  ): Promise<number> {
    return (await this.waits?.sweep(opts)) ?? 0;
  }

  public async recheckHolds(): Promise<Array<CreateTaskInput>> {
    if (!this.boards) return [];
    const now = this.now();
    const tasks: Array<CreateTaskInput> = [];
    // Started here, by organization: their tasks aren't made until after.
    const started = new Map<string, number>();
    const holds = (await this.boards.holds()).sort((a, b) =>
      (a.since ?? a.updatedAt).localeCompare(b.since ?? b.updatedAt),
    );
    for (const hold of holds) {
      if (hold.nextCheckAt && hold.nextCheckAt > now) continue;
      const owner = (ownerOfTask(hold.task) ?? "").toLowerCase();
      try {
        const task = await this.tryRelease(
          hold.contentId,
          `hold:${hold.contentId}:${(hold.checks ?? 0) + 1}`,
          started.get(owner) ?? 0,
        );
        if (task) {
          tasks.push(task);
          started.set(owner, (started.get(owner) ?? 0) + 1);
        }
      } catch (error) {
        this.log({
          msg: "kado.hold_recheck_failed",
          contentId: hold.contentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return tasks;
  }

  /**
   * The scheduled sweep of ready columns: open issues assigned to Kado (or
   * carrying its start label) that sit in a ready column with nothing
   * running, waiting or stopped on them. These are cards no event will
   * start: filed by Kado itself, or moved back after an earlier run. Each
   * becomes a task, within its organization's working-column room.
   */
  public async sweepReadyColumns(): Promise<Array<CreateTaskInput>> {
    if (!this.boards || !this.coordinator) return [];
    const ready = new Map<string, Set<string>>();
    for (const board of await this.coordinator.listBoards()) {
      if (board.settings.ready?.length) {
        ready.set(
          board.board,
          new Set(board.settings.ready.map((c) => c.toLowerCase())),
        );
      }
    }
    if (!ready.size) return [];
    // A scan of every board item: affordable every 15 minutes (the caller
    // holds a lock), and the table has no index by board to narrow it. The
    // early return above keeps it to deployments with a ready column.
    const cards = (await this.coordinator.listBoardItems())
      .filter((i) => ready.get(i.board)?.has((i.column ?? "").toLowerCase()))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    // The newest column change per card across its boards, so a card moved
    // back on one board isn't hidden by an older record on another.
    const movedAt = new Map<string, string>();
    for (const card of cards) {
      const at = card.columnChangedAt;
      if (at && at > (movedAt.get(card.contentId) ?? "")) {
        movedAt.set(card.contentId, at);
      }
    }
    const tasks: Array<CreateTaskInput> = [];
    // Started here, by organization: their tasks aren't made until after.
    const started = new Map<string, number>();
    const seen = new Set<string>();
    const groups = new Map<string, Array<string>>();
    for (const card of cards) {
      if (seen.has(card.contentId)) continue;
      seen.add(card.contentId);
      const owner = card.board.slice(0, card.board.lastIndexOf("/"));
      groups.set(owner, [...(groups.get(owner) ?? []), card.contentId]);
    }
    for (const [owner, ids] of groups) {
      let installationId: number;
      try {
        installationId = await this.app.installationFor(owner);
      } catch {
        continue;
      }
      const label = await this.startLabel(owner).catch(() => undefined);
      if (!label) continue;
      const key = owner.toLowerCase();
      // Once per organization: a spent budget starts nothing, and a full
      // working column has no room for what's left.
      if (await this.coordinator.budgetReached(owner).catch(() => undefined)) {
        continue;
      }
      const room = await this.coordinator.drinking(owner);
      const full = () =>
        Boolean(room && room.used + (started.get(key) ?? 0) >= room.limit);
      if (full()) continue;
      for (let i = 0; i < ids.length && !full(); i += 50) {
        let found: Array<ReadyCard | null>;
        try {
          found = (
            await this.app.graphql<{ nodes: Array<ReadyCard | null> }>(
              installationId,
              READY_CARDS,
              { ids: ids.slice(i, i + 50) },
            )
          ).nodes;
        } catch (error) {
          this.log({
            msg: "kado.ready_sweep_failed",
            owner,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        for (const card of found) {
          if (full()) break;
          if (!card?.id || card.state !== "OPEN" || !card.repository) continue;
          try {
            const issue: Issue = {
              node_id: card.id,
              number: card.number,
              title: card.title,
              body: card.body,
              html_url: card.url,
              state: "open",
              ...(card.authorAssociation
                ? { author_association: card.authorAssociation }
                : {}),
              ...(card.author ? { user: { login: card.author.login } } : {}),
              labels: card.labels.nodes,
              assignees: card.assignees.nodes,
              ...(card.issueType ? { type: card.issueType } : {}),
            };
            if (
              !this.asked(issue, label) ||
              (issue.labels ?? []).some((l) => sameName(l.name, HELP_LABEL)) ||
              !(await this.unclaimed(card.id, movedAt.get(card.id)))
            ) {
              continue;
            }
            const repository = {
              id: 0,
              name: card.repository.name,
              full_name: card.repository.nameWithOwner,
              default_branch: card.repository.defaultBranchRef?.name ?? "main",
              owner: {
                login: card.repository.owner.login,
                type: card.repository.owner.__typename ?? "Organization",
              },
            } as NonNullable<WebhookPayload["repository"]>;
            const requestedBy = await this.sweepRequester(
              installationId,
              repository,
              card,
              label,
            );
            if (!requestedBy) {
              this.log({
                msg: "kado.ready_sweep_skipped",
                reason: "no member asked for it",
                contentId: card.id,
              });
              continue;
            }
            // Read before the task is drafted: a start that lands between
            // here and the create takes the conversation, and the create
            // then returns that task rather than a second one.
            const pointed = await this.coordinator.taskForConversation(
              `github:${card.id}`,
            );
            const drafted = await this.issueTask({
              deliveryId: `ready-sweep:${card.id}:${this.now()}`,
              installationId,
              repository,
              issue,
              requestedBy,
              trigger: "assigned",
            });
            if (!drafted) continue;
            const task: CreateTaskInput = {
              ...drafted,
              expectConversation: {
                name: `github:${card.id}`,
                ...(pointed ? { taskId: pointed.taskId } : {}),
              },
            };
            if (await this.claim(task)) continue;
            tasks.push(task);
            started.set(key, (started.get(key) ?? 0) + 1);
          } catch (error) {
            this.log({
              msg: "kado.ready_sweep_card_failed",
              contentId: card.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
    return tasks;
  }

  /** Whether a login is Kado's own (GraphQL names its bot without "[bot]"). */
  private kadoOwn(login: string | undefined): boolean {
    if (!login) return false;
    const bare = (l: string) =>
      l
        .trim()
        .replace(/^@/, "")
        .replace(/\[bot\]$/i, "")
        .toLowerCase();
    return [this.app.accountLogin, this.app.botLogin].some(
      (own) => bare(own) === bare(login),
    );
  }

  /**
   * Who a swept card's run is for, held to the check the assignment and
   * label webhooks apply: a member. That's whoever last assigned or
   * labelled it, else its author. A card Kado filed itself, with nobody
   * else to name, is Kado's own request. Undefined when no member asked.
   */
  private async sweepRequester(
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    card: ReadyCard,
    label: string,
  ): Promise<string | undefined> {
    const asked = (card.timelineItems?.nodes ?? []).filter((n) =>
      n?.__typename === "LabeledEvent"
        ? n.label && sameName(n.label.name, label)
        : n?.assignee?.login && this.kadoOwn(n.assignee.login),
    );
    const actors = [...asked]
      .reverse()
      .map((n) => n?.actor)
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
    const human = actors.find(
      (a) => !this.kadoOwn(a.login) && a.__typename !== "Bot",
    );
    const candidate =
      human?.login ??
      (card.author &&
      !this.kadoOwn(card.author.login) &&
      card.author.login &&
      !/\[bot\]$/.test(card.author.login)
        ? card.author.login
        : undefined);
    if (candidate) {
      return (await this.isMember(installationId, repository, candidate))
        ? candidate
        : undefined;
    }
    // Only Kado (or a bot) is on record: trusted only if Kado filed it.
    return this.kadoOwn(card.author?.login) ? this.app.accountLogin : undefined;
  }

  /**
   * Whether nothing of Kado's already has this issue: no run going, no
   * hold, no wait on other work or on a person, and no stop to answer.
   */
  private async unclaimed(
    contentId: string,
    movedAt?: string,
  ): Promise<boolean> {
    if (await this.boards!.hold(contentId)) return false;
    const task = await this.coordinator!.taskForConversation(
      `github:${contentId}`,
    );
    // A QA run on the card, still going or stopped for a person, is a
    // handoff nobody has answered.
    const qa = await this.coordinator!.taskForConversation(
      `qa:github:${contentId}`,
    );
    if (qa) {
      if (qa.waiting || qa.urgent || qa.guardStopRule) return false;
      if (await this.coordinator!.activeAssignment(qa)) return false;
    }
    if (!task) return true;
    if (task.waiting || task.urgent || task.guardStopRule) return false;
    if (await this.coordinator!.activeAssignment(task)) return false;
    // Its run ended (done, failed or cancelled) and the card is still here:
    // only one seen moving after that run ended was put back.
    const last = task.assignmentIds.length
      ? await this.coordinator!.getAssignment(
          task.assignmentIds[task.assignmentIds.length - 1],
        )
      : undefined;
    return !last || (movedAt !== undefined && movedAt > last.updatedAt);
  }

  /** Drop a held request once the issue is neither assigned to Kado nor labelled for it. */
  private async dropHold(contentId: string, trigger: "assigned") {
    const hold = await this.boards?.hold(contentId);
    if (!hold || hold.trigger !== trigger) return;
    if (!(await this.boards!.removeHold(contentId))) return;
    await this.writeComment(
      hold.task,
      [
        HOLD_MARKER,
        "I'm no longer assigned or labelled, so I won't start this.",
      ].join("\n"),
      hold.commentId,
    );
  }

  private async stillAsked(task: CreateTaskInput): Promise<boolean> {
    const c = task.source.context ?? {};
    const issue = await this.app.request<Issue>(
      Number(c.installationId),
      "GET",
      `/repos/${String(c.owner)}/${String(c.repo)}/issues/${Number(c.issueNumber)}`,
      undefined,
      String(c.repo),
    );
    return this.asked(issue, await this.startLabel(String(c.owner)));
  }

  /** Post a comment on the task's issue, or edit the one already there. */
  private async writeComment(
    task: CreateTaskInput,
    body: string,
    commentId?: string,
  ): Promise<string | undefined> {
    const c = task.source.context ?? {};
    const base = `/repos/${String(c.owner)}/${String(c.repo)}/issues`;
    try {
      if (commentId) {
        await this.app.request(
          Number(c.installationId),
          "PATCH",
          `${base}/comments/${commentId}`,
          { body },
          String(c.repo),
        );
        return commentId;
      }
      const created = await this.app.request<{ id: number }>(
        Number(c.installationId),
        "POST",
        `${base}/${Number(c.issueNumber)}/comments`,
        { body },
        String(c.repo),
      );
      return String(created.id);
    } catch (error) {
      this.log({
        msg: "kado.hold_comment_failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return commentId;
    }
  }

  /** Someone left an organization Kado serves: forget them. */
  private async onOrganization(body: WebhookPayload) {
    const org = body.organization?.login;
    const login = body.membership?.user?.login;
    if (body.action !== "member_removed" || !org || !login) return;
    if (!this.app.serves(org) || !this.memory) return;
    const removed = await unlessUnsupported(
      () => this.memory!.forget(org, login),
      0,
    );
    this.log({ msg: "kado.member_forgotten", owner: org, removed });
  }

  /**
   * A member commented on an issue Kado asked for help on: they're who
   * answers for this repository. Counted once per issue.
   */
  private async learnHelper(event: string, body: WebhookPayload) {
    const { repository, installation, sender, issue } = body;
    if (
      !this.memory ||
      event !== "issue_comment" ||
      body.action !== "created" ||
      !repository ||
      !installation ||
      !sender ||
      !issue ||
      isKado(this.app, sender.login) ||
      !(issue.labels ?? []).some((l) => l.name === HELP_LABEL)
    ) {
      return;
    }
    if (!(await this.isMember(installation.id, repository, sender.login))) {
      return;
    }
    await unlessUnsupported(
      () =>
        this.memory!.learn(repository.owner.login, {
          kind: "person",
          role: "helper",
          repository: repository.name,
          subject: sender.login,
          ref: `${repository.full_name}#${issue.number}`,
          link: body.comment?.html_url ?? issue.html_url,
        }),
      false,
    );
  }

  /**
   * Organization repositories: the sender must be a member. Personal
   * repositories: the owner or a collaborator.
   */
  /**
   * Pass a comment to the task waiting on a question there, from a member.
   * Returns whether there was one.
   */
  /**
   * A comment on an issue whose PR Kado opened and is still open goes to
   * that PR's follow-ups. Returns whether it did.
   */
  private async issueFeedback(
    installationId: number,
    repository: string,
    issue: { number: number; node_id?: string },
    author: string,
    comment: {
      id: number;
      body: string;
      html_url?: string;
      created_at?: string;
    },
  ): Promise<boolean> {
    const task = await this.coordinator?.taskForConversation(
      `github:${issue.node_id}`,
    );
    if (!task?.pullRequestNumber) return false;
    const pr = await this.coordinator!.getPullRequest(
      repository,
      task.pullRequestNumber,
    );
    if (!pr || pr.done) return false;
    return this.pulls!.followUps.onFeedback(
      repository,
      task.pullRequestNumber,
      installationId,
      {
        id: `comment:${comment.id}`,
        kind: "comment",
        author,
        body: comment.body,
        ...(comment.html_url ? { url: comment.html_url } : {}),
        at: comment.created_at ?? new Date().toISOString(),
      },
    );
  }

  private async answered(
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    conversation: string,
    sender: string,
    text: string,
  ): Promise<boolean> {
    const task = await this.coordinator!.taskForConversation(conversation);
    if (!task) return false;
    const active = await this.coordinator!.activeAssignment(task);
    if (!task.waiting && active?.state !== "waiting_for_input") return false;
    if (!(await this.isMember(installationId, repository, sender))) {
      this.log({
        msg: "kado.github_ignored",
        reason: "answer from a non-member",
        sender,
        repository: repository.full_name,
      });
      return true;
    }
    const answer = withoutMention(text, this.app.accountLogin).trim();
    if (CANCEL.test(answer)) return false;
    const how = await this.coordinator!.answer(task.taskId, answer, sender);
    this.log({ msg: "kado.answered", taskId: task.taskId, by: sender, how });
    return true;
  }

  /** A card with workflow runs entered a column: carry on from its step. */
  private async enteredStage(contentId: string, board: string) {
    if (!this.workflows || !this.boards) return;
    // The latest run: runsOf is oldest first.
    const last = (await this.workflows.runsOf(contentId)).pop();
    if (!last?.surface) return;
    const card = {
      card: contentId,
      surface: last.surface,
      // The workflow the card runs, whoever picked it.
      labels: [`workflow:${last.workflow.name}`],
    };
    for (const place of await this.boards.workflowPlaces(contentId)) {
      if (place.board !== board) continue;
      await this.workflows.onColumn(card, place);
    }
  }

  /** Stop a task's running work. Returns whether anything was running. */
  private async cancelTask(
    task: TaskRecord | undefined,
    by: string,
  ): Promise<boolean> {
    if (!this.coordinator || !task) return false;
    const active = await this.coordinator.activeAssignment(task);
    if (!active) return false;
    await this.coordinator.requestCancel(active.assignmentId);
    this.log({
      msg: "kado.canceled",
      assignmentId: active.assignmentId,
      by,
    });
    return true;
  }

  /**
   * A conversation turn on GitHub: an agent with Kado's tools reads the
   * thread and answers in a comment, doing whatever was asked along the way.
   */
  private async turn(
    deliveryId: string,
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    issue: Issue,
    login: string,
    comment: { id?: number; body: string },
    routed: Route,
  ): Promise<CreateTaskInput | undefined> {
    const owner = repository.owner.login;
    const link = await this.coordinator!.getOrgLink(owner.toLowerCase());
    const workspace = link
      ? await this.coordinator!.getSlackWorkspace(link.team)
      : undefined;
    const runtime = await this.coordinator!.runtimeFor([owner.toLowerCase()]);
    if (!runtime) {
      this.log({
        msg: "kado.github_ignored",
        reason: "no machines to talk on",
        repository: repository.full_name,
      });
      return undefined;
    }
    // Seen: the way a person shows they're on it.
    await this.app
      .request(
        installationId,
        "POST",
        comment.id
          ? `/repos/${repository.full_name}/issues/comments/${comment.id}/reactions`
          : `/repos/${repository.full_name}/issues/${issue.number}/reactions`,
        { content: "eyes" },
        repository.name,
      )
      .catch(() => undefined);
    const commentsReply = await this.app
      .request<
        Array<{
          user?: { login: string; type?: string };
          body?: string;
          author_association?: string;
        }>
      >(
        installationId,
        "GET",
        `/repos/${repository.full_name}/issues/${issue.number}/comments?per_page=100`,
        undefined,
        repository.name,
      )
      .catch(() => []);
    const comments = Array.isArray(commentsReply) ? commentsReply : [];
    const history: Array<ChatMessage> = [
      {
        role: "user",
        content: [
          {
            text: `${issue.pull_request ? "PR" : "Issue"} ${repository.full_name}#${issue.number}: ${issue.title}\n\n${(issue.body ?? "").trim().slice(0, 4_000) || "(no description)"}`,
          },
        ],
      },
      ...comments
        .slice(-20)
        .filter((c) => c.body && !c.body.includes("<!-- kado:"))
        .map((c): ChatMessage =>
          c.user?.login === this.app.botLogin
            ? {
                role: "assistant",
                content: [{ text: c.body!.slice(0, 2_000) }],
              }
            : {
                role: "user",
                content: [
                  {
                    text: `@${c.user?.login ?? "someone"}${c.user?.type === "Bot" ? " (bot)" : ""}: ${c.body!.slice(0, 2_000)}`,
                  },
                ],
              },
        ),
    ];
    const attachments = await this.coordinator!.keepImages(
      await issueImages(
        this.app,
        installationId,
        repository.full_name,
        issue.number,
      ),
      (entry) => this.log(entry),
    );
    const about = issue.pull_request
      ? await this.taskOfPull(repository.full_name, issue.number)
      : issue.node_id
        ? await this.coordinator!.taskForConversation(`github:${issue.node_id}`)
        : undefined;
    const where = {
      team: workspace?.team ?? "",
      channel: "",
      threadTs: "github",
      user: "",
      userName: login,
      login,
      owners: workspace?.owners ?? [owner.toLowerCase()],
      workspaceName: workspace?.name,
      surface: "github" as const,
      where: `${repository.full_name}#${issue.number}`,
      ...(about ? { taskId: about.taskId } : {}),
    };
    return {
      kind: "converse",
      source: {
        kind: this.source,
        deliveryId,
        link: issue.html_url,
        context: {
          installationId,
          owner,
          repo: repository.name,
          issueNumber: issue.number,
          // No issueNodeId: a conversation must not take over the issue's
          // pointer to its work.
          defaultBranch: repository.default_branch,
          requestedBy: login,
          surface: "github",
          ...(about ? { aboutTask: about.taskId } : {}),
        },
      },
      title: `Reply on ${repository.full_name}#${issue.number}`,
      instructions: await this.talk!.instructions(
        where,
        history,
        `@${login}: ${comment.body}`,
      ),
      // On the organization's own machines, like a Slack turn.
      repository: `${runtime.owner}/_conversation`,
      tier: routed.tier,
      ...(routed.model ? { model: routed.model } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  /** A review for a member who can read the repository; others are ignored. */
  private async review(
    deliveryId: string,
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    number: number,
    by: string,
  ): Promise<CreateTaskInput | undefined> {
    if (by === this.app.botLogin) return undefined;
    if (!(await this.isMember(installationId, repository, by))) {
      this.log({
        msg: "kado.github_ignored",
        reason: "review asked by a non-member",
        sender: by,
        repository: repository.full_name,
      });
      return undefined;
    }
    return reviewTask({
      get: <T>(path: string) =>
        this.app.request<T>(
          installationId,
          "GET",
          `/repos/${repository.full_name}${path}`,
          undefined,
          repository.name,
        ),
      installationId,
      owner: repository.owner.login,
      repo: repository.name,
      number,
      requestedBy: by,
      deliveryId,
      ...(this.coordinator
        ? {
            attachments: await this.coordinator.keepImages(
              await issueImages(
                this.app,
                installationId,
                repository.full_name,
                number,
              ),
              (entry) => this.log(entry),
            ),
          }
        : {}),
    });
  }

  /** QA for a member who can read the repository; others are ignored. */
  private async qaFor(
    deliveryId: string,
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    number: number,
    by: string,
    /** Numbered steps the comment gave, run as the plan. */
    plan?: QaPlan,
  ): Promise<CreateTaskInput | undefined> {
    if (!this.qa || by === this.app.botLogin) return undefined;
    if (!(await this.isMember(installationId, repository, by))) {
      this.log({
        msg: "kado.github_ignored",
        reason: "QA asked by a non-member",
        sender: by,
        repository: repository.full_name,
      });
      return undefined;
    }
    return this.qa.task({
      owner: repository.owner.login,
      repo: repository.name,
      number,
      requestedBy: by,
      deliveryId,
      installationId,
      ...(plan ? { plan } : {}),
      ...(this.coordinator
        ? {
            attachments: await this.coordinator.keepImages(
              await issueImages(
                this.app,
                installationId,
                repository.full_name,
                number,
              ),
              (entry) => this.log(entry),
            ),
          }
        : {}),
    });
  }

  /**
   * A repository renamed, or moved to another account (a person's
   * repositories into their new organization, say): Kado's settings, PRs,
   * channel defaults and unfinished work for it follow.
   */
  private async onRepository(body: WebhookPayload) {
    const repository = body.repository;
    if (!repository || !this.coordinator) return;
    const changes = body.changes as
      | {
          repository?: { name?: { from?: string } };
          owner?: {
            from?: {
              user?: { login?: string };
              organization?: { login?: string };
            };
          };
        }
      | undefined;
    let from: string | undefined;
    if (body.action === "renamed" && changes?.repository?.name?.from) {
      from = `${repository.owner.login}/${changes.repository.name.from}`;
    } else if (body.action === "transferred") {
      const owner =
        changes?.owner?.from?.organization?.login ??
        changes?.owner?.from?.user?.login;
      if (owner) from = `${owner}/${repository.name}`;
    }
    if (!from) return;
    const moved = await this.coordinator.moveRepository(
      from,
      repository.full_name,
    );
    this.log({
      msg: "kado.repository_moved",
      from,
      to: repository.full_name,
      moved,
    });
  }

  /** The task behind one of Kado's PRs. */
  private async taskOfPull(repository: string, number: number) {
    const pr = await this.coordinator?.getPullRequest(repository, number);
    return pr ? this.coordinator!.getTask(pr.taskId) : undefined;
  }

  private async comment(
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    number: number,
    body: string,
  ) {
    await this.app
      .request(
        installationId,
        "POST",
        `/repos/${repository.full_name}/issues/${number}/comments`,
        { body },
        repository.name,
      )
      .catch((error: unknown) =>
        this.log({
          msg: "kado.github_comment_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }

  /**
   * What happened the last time Kado worked on an issue: its PR, so new
   * work picks up from there.
   */
  private async history(
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    issueNumber: number,
    onto?: { readonly pullNumber: number; readonly headRef: string },
  ): Promise<Array<string>> {
    // The PR's own base, which may not be the default branch.
    const base = onto
      ? ((
          await this.app
            .request<{ base?: { ref?: string } }>(
              installationId,
              "GET",
              `/repos/${repository.full_name}/pulls/${onto.pullNumber}`,
              undefined,
              repository.name,
            )
            .catch(() => undefined)
        )?.base?.ref ?? repository.default_branch)
      : repository.default_branch;
    const [issueSide, pullSide, commits] = await Promise.all([
      fetchConversation(
        this.app,
        installationId,
        repository.full_name,
        issueNumber,
      ),
      onto && onto.pullNumber !== issueNumber
        ? fetchConversation(
            this.app,
            installationId,
            repository.full_name,
            onto.pullNumber,
          )
        : [],
      onto
        ? fetchBranchLog(
            this.app,
            installationId,
            repository.full_name,
            base,
            onto.headRef,
          )
        : [],
    ]);
    return conversationSection({
      entries: [...issueSide, ...pullSide].sort((a, b) =>
        a.at.localeCompare(b.at),
      ),
      commits,
      base,
    });
  }

  private async earlier(conversation: string): Promise<Array<string>> {
    const task = await this.coordinator!.taskForConversation(conversation);
    if (!task) return [];
    return [
      "",
      "## Earlier on this issue",
      "",
      task.pullRequestUrl
        ? `Kado already worked on this and opened ${task.pullRequestUrl}. Check its state before starting over; build on it if it's still open.`
        : "Kado already worked on this, without a PR.",
      "",
      "The whole conversation since is below.",
    ];
  }

  private async isMember(
    installationId: number,
    repository: NonNullable<WebhookPayload["repository"]>,
    login: string,
  ): Promise<boolean> {
    if (repository.owner.type === "Organization") {
      const status = await this.app.status(
        installationId,
        "GET",
        `/orgs/${repository.owner.login}/members/${encodeURIComponent(login)}`,
      );
      return membership(
        status,
        `whether ${login} is a member of ${repository.owner.login}`,
      );
    }
    if (login.toLowerCase() === repository.owner.login.toLowerCase()) {
      return true;
    }
    const status = await this.app.status(
      installationId,
      "GET",
      `/repos/${repository.full_name}/collaborators/${encodeURIComponent(login)}`,
      repository.name,
    );
    return membership(
      status,
      `whether ${login} is a collaborator on ${repository.full_name}`,
    );
  }
}
