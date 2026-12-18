import type { Integration, IncomingRequest, IngressEnvelope } from "../ingress";
import { isMember } from "./intake/membership";
import { Intake } from "./intake/context";
import type { IntakeOptions } from "./intake/context";
import type { CreateTaskInput } from "../coordinator";
import type { CardCase } from "./card-rules";
import { readiness } from "./intake/gates/readiness";
import type { Repository } from "./intake/webhook";
import { answered } from "./intake/conversation/answers";
import type { Figma } from "../figma";
import type { WorkflowCards } from "../workflows";
import { cardOfTask } from "./workflow-cards";
import type { QaStarter } from "./qa";
import type { HeldActions } from "../guard/held";
import { verify } from "./intake/events/verify";
import { normalize } from "./intake/events/normalize";
import type { WorkRequest } from "./intake/issue/request";
import type { PublicIssueTaskRequest } from "./intake/public-payload";
import { workOnIssue } from "./intake/issue/work";
import { issueTask } from "./intake/issue/task";
import { tryRelease, recheckHolds } from "./intake/gates/recheck";
import { sweepReadyColumns } from "./intake/sweep/sweep";
import { replenishBoards } from "./intake/sweep/replenish";

export { isPermissionError } from "./app";

export {
  AGENT_NAMES,
  requestedAgent,
  teamAuthor,
  rerunRole,
} from "./intake/requests";

export { SELF_CHECK, gateGuidance } from "./intake/issue/instructions";

export { nextCheck } from "./intake/gates/hold-message";

export type { GitHubEnvelopePayload } from "./intake/public-payload";

/**
 * GitHub through the Kado App. Work starts when an organization member
 * assigns an issue to the `kado` account, adds its start label, or mentions
 * it in a new issue or an issue comment. Everything else, including Kado's own comments, is ignored.
 */
export class GitHubIntegration implements Integration {
  public readonly source = "github";

  private readonly ctx: Intake;
  public constructor(...options: IntakeOptions) {
    this.ctx = new Intake(options, this, {
      isMember: ({ installationId, repository }, login) =>
        this.isMember(installationId, repository, login),
      readiness: (args) =>
        this.readiness(args.contentId, args.task, args.event, args.reserved),
      answered: (args) =>
        this.answered(
          args.installationId,
          args.repository,
          args.conversation,
          args.sender,
          args.text,
        ),
    });
  }
  private isMember(
    installationId: number,
    repository: Repository,
    login: string,
  ) {
    return isMember(this.ctx, { installationId, repository }, login);
  }
  private readiness(
    ...[contentId, task, event, reserved]: [
      string,
      CreateTaskInput,
      CardCase["event"],
      number?,
    ]
  ) {
    return readiness(this.ctx, { contentId, task, event, reserved });
  }
  private answered(
    ...[installationId, repository, conversation, sender, text]: [
      number,
      Repository,
      string,
      string,
      string,
    ]
  ) {
    return answered(this.ctx, {
      installationId,
      repository,
      conversation,
      sender,
      text,
    });
  }
  /** Attach the Figma frames an issue links to, read with its org's token. */
  public withFigma(figma: Figma | undefined): this {
    this.ctx.figma = figma;

    return this;
  }

  /** Run the workflows boards bind to cards, and take their approvals. */
  public withWorkflows(workflows: WorkflowCards | undefined): this {
    this.ctx.workflows = workflows;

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

    if (!card || !this.ctx.workflows) {
      return false;
    }

    const places = (await this.ctx.boards?.workflowPlaces(card.card)) ?? [];

    return this.ctx.workflows.intake(card, places);
  }

  /** Test merged work when asked, or when its card enters Testing. */
  public withQa(qa: QaStarter | undefined): this {
    this.ctx.qa = qa;

    return this;
  }

  /** Let members allow or deny what the guard held, with a comment. */
  public withHeld(held: Pick<HeldActions, "decide"> | undefined): this {
    this.ctx.heldActions = held;

    return this;
  }

  public verify(request: IncomingRequest) {
    return verify(this.ctx, request);
  }
  public normalize(envelope: IngressEnvelope) {
    return normalize(this.ctx, envelope);
  }
  public workOnIssue(args: WorkRequest) {
    return workOnIssue(this.ctx, args);
  }
  public issueTask(
    args: PublicIssueTaskRequest,
  ): Promise<CreateTaskInput | undefined> {
    return issueTask(this.ctx, args);
  }
  public tryRelease(
    contentId: string,
    deliveryId: string,
    reserved = 0,
  ): Promise<CreateTaskInput | undefined> {
    return tryRelease(this.ctx, { contentId, deliveryId, reserved });
  }
  public recheckHolds() {
    return recheckHolds(this.ctx);
  }
  public sweepReadyColumns() {
    return sweepReadyColumns(this.ctx);
  }
  public replenishBoards() {
    return replenishBoards(this.ctx);
  }
  /** The backstop for waits whose closing event never came. */
  public async sweepWaits(
    opts: { landedOnly?: boolean } = {},
  ): Promise<number> {
    return (await this.ctx.waits?.sweep(opts)) ?? 0;
  }
}
