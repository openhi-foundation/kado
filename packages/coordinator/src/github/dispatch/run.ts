import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
  OutboxRecord,
} from "../../coordinator";
import type { ArtifactStore } from "../../artifacts";
import type { OrgMemoryProvider } from "../../memory-provider";
import type { SlackThread } from "../../slack/replies";
import type { GitHubApp } from "../app";
import type { GitHubBoards } from "../boards";
import type { GitHubCheckFixes } from "../fixes";
import type { GitHubFollowUps } from "../followups";
import type { GitHubPublisher, PublishContext } from "../publisher";
import type { DependencyWaits } from "../waits";
import type { GitHubLead } from "../lead";
import type { QaDelivery } from "../delivery";

export type DeliveryThread = Parameters<Coordinator["watchIssue"]>[1];

export type DeliveryArgs = [
  app: GitHubApp,
  coordinator: Coordinator,
  artifacts: ArtifactStore,
  boards?: GitHubBoards,
  memory?: OrgMemoryProvider,
  notify?: (thread: DeliveryThread, text: string) => Promise<void>,
];

export type ScreenshotArgs = [
  context: PublishContext,
  assignment: AssignmentRecord,
  attempt: AttemptRecord | undefined,
  pullNumber: number,
];

export interface DeliveryServices {
  readonly app: DeliveryArgs[0];
  readonly coordinator: DeliveryArgs[1];
  readonly artifacts: DeliveryArgs[2];
  readonly boards?: DeliveryArgs[3];
  readonly memory?: DeliveryArgs[4];
  readonly notify?: DeliveryArgs[5];
  fixes: GitHubCheckFixes;
  followUps: GitHubFollowUps;
  publisher: GitHubPublisher;
  waits: DependencyWaits;
  qa: QaDelivery;
  lead?: GitHubLead;
  commentScreenshots: (...args: ScreenshotArgs) => Promise<void>;
}

export interface DeliveryRun {
  services: DeliveryServices;
  context: PublishContext;
  record: OutboxRecord;
  assignment: AssignmentRecord;
  attempt: AttemptRecord | undefined;
  terminal: boolean;
}

export type Destination = Pick<DeliveryRun, "services" | "context" | "record">;

export function requireAttempt({ attempt }: DeliveryRun) {
  if (!attempt) {
    throw new Error("Missing attempt for GitHub delivery");
  }

  return attempt;
}

export function conversationOf(context: PublishContext) {
  return context.pullNumber && (context.followUp || !context.issueNumber)
    ? context.pullNumber
    : context.issueNumber;
}

export function threadFrom({
  source,
}: AssignmentRecord): SlackThread | undefined {
  const c = source.context;

  if (!c?.team || !c.channel || !c.threadTs) {
    return undefined;
  }

  return {
    team: String(c.team),
    channel: String(c.channel),
    threadTs: String(c.threadTs),
  };
}

export function successfulSummary({ record, attempt }: DeliveryRun) {
  return record.state === "succeeded" ? attempt?.result?.summary : undefined;
}

export function onExistingPull(context: PublishContext) {
  return Boolean(context.followUp || context.pullNumber);
}

export function machineNameOf(record: OutboxRecord) {
  return record.detail?.machineName ?? "a machine";
}

export function requesterMention(assignment: AssignmentRecord) {
  const asker = assignment.source.context?.requestedBy;

  return asker ? `@${String(asker)} ` : "";
}
