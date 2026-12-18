import type { isMember } from "./membership";
import type { GitHubApp } from "../app";
import { DependencyWaits } from "../waits";
import type { GitHubBoards } from "../boards";
import type { GitHubPullRequests } from "../pulls";
import type { OrgMemoryProvider } from "../../memory-provider";
import type { Coordinator } from "../../coordinator";
import type { ModelFor } from "../../models/metered";
import type { RoleDefinition } from "@kado/protocol";
import type { AssistantContext } from "../../assistant/assistant";
import type { ChatMessage } from "../../assistant/model";
import type { Figma } from "../../figma";
import type { QaStarter } from "../qa";
import type { WorkflowCards } from "../../workflows";
import type { HeldActions } from "../../guard/held";
import type { GitHubIntegration } from "../integration";
import type { readiness } from "./gates/readiness";
import type { answered } from "./conversation/answers";
import { writeEvent } from "../../substrate/utils/log";
import type { EventLogger } from "../../substrate/utils/log";

export type IntakeOptions = [
  app: GitHubApp,
  webhookSecret: string,
  log?: EventLogger,
  boards?: GitHubBoards,
  pulls?: GitHubPullRequests,
  now?: () => string,
  memory?: OrgMemoryProvider,
  coordinator?: Coordinator,
  talk?: {
    readonly router: ModelFor;
    /** An organization's roles, for the router to pick one from. */
    readonly roles?: (owner: string) => Promise<ReadonlyArray<RoleDefinition>>;
    readonly instructions: (
      context: Omit<AssistantContext, "post">,
      history: ReadonlyArray<ChatMessage>,
      text: string,
    ) => Promise<string>;
  },
];

export class Intake {
  public figma?: Figma;
  /** QA runs, asked for or started by a card entering Testing. */
  public qa?: QaStarter;
  /** Workflows bound to cards, when a provider is connected. */
  public workflows?: WorkflowCards;
  /** What the guard held, for a member's allow or deny. */
  public heldActions?: Pick<HeldActions, "decide">;

  readonly labelled = new Set<string>();
  readonly waits?: DependencyWaits;
  readonly app;
  readonly webhookSecret;
  readonly log;
  readonly boards;
  readonly pulls;
  readonly now;
  readonly memory;
  readonly coordinator;
  readonly talk;
  constructor(
    [
      app,
      webhookSecret,
      log = writeEvent,
      boards,
      pulls,
      now = () => new Date().toISOString(),
      memory,
      coordinator,
      talk,
    ]: IntakeOptions,
    readonly api: Pick<GitHubIntegration, "claim" | "issueTask" | "tryRelease">,
    readonly handlers: {
      isMember: (
        request: Parameters<typeof isMember>[1],
        login: string,
      ) => Promise<boolean>;
      readiness: (
        request: Parameters<typeof readiness>[1],
      ) => ReturnType<typeof readiness>;
      answered: (
        request: Parameters<typeof answered>[1],
      ) => ReturnType<typeof answered>;
    },
  ) {
    this.app = app;
    this.webhookSecret = webhookSecret;
    this.log = log;
    this.boards = boards;
    this.pulls = pulls;
    this.now = now;
    this.memory = memory;
    this.coordinator = coordinator;
    this.talk = talk;

    if (coordinator) {
      this.waits = new DependencyWaits(app, coordinator, log);
    }
  }
  get store() {
    if (!this.coordinator) {
      throw new TypeError("GitHub intake requires a coordinator");
    }

    return this.coordinator;
  }
  get projects() {
    if (!this.boards) {
      throw new TypeError("GitHub intake requires boards");
    }

    return this.boards;
  }
}
