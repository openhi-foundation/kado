import { storedRecord, storedRecords, tryStoredRecord } from "../../table";
import { AssignmentRecord } from "./assignment";
import { AttemptRecord } from "./attempt";
import { RepositoryRecord } from "./common";
import { BoardItemRecord, BoardRecord, HoldRecord } from "./boards";
import { PullRequestRecord } from "./github";
import {
  LocalRunsRecord,
  OrgLinkRecord,
  OrgModelsRecord,
  OrgRoleRecord,
  OrgWorkflowsRecord,
  OwnerRecord,
  PoolRecord,
  WorkerRecord,
} from "./org";
import {
  CheckinItemRecord,
  OnboardingRecord,
  SlackChannelRecord,
  SlackMentionRecord,
  SlackUserRecord,
  SlackWorkspaceRecord,
} from "./slack";
import { OutboxRecord, TaskRecord } from "./task";

export const readWorker = storedRecord(WorkerRecord, "worker");

export const readWorkers = storedRecords(WorkerRecord, "worker");

export const readAssignment = storedRecord(AssignmentRecord, "assignment");

export const readAssignments = storedRecords(AssignmentRecord, "assignment");

export const tryReadAssignment = tryStoredRecord(
  AssignmentRecord,
  "assignment",
);

export const readAttempt = storedRecord(AttemptRecord, "attempt");

export const readOutboxes = storedRecords(OutboxRecord, "outbox record");

export const readTask = storedRecord(TaskRecord, "task");

export const readTasks = storedRecords(TaskRecord, "task");

export const tryReadTask = tryStoredRecord(TaskRecord, "task");

export const readPool = storedRecord(PoolRecord, "pool");

export const readPools = storedRecords(PoolRecord, "pool");

export const readOwner = storedRecord(OwnerRecord, "owner");

export const readOwners = storedRecords(OwnerRecord, "owner");

export const readSlackWorkspace = storedRecord(
  SlackWorkspaceRecord,
  "Slack workspace",
);

export const readSlackWorkspaces = storedRecords(
  SlackWorkspaceRecord,
  "Slack workspace",
);

export const readSlackChannel = storedRecord(
  SlackChannelRecord,
  "Slack channel",
);

export const readSlackChannels = storedRecords(
  SlackChannelRecord,
  "Slack channel",
);

export const tryReadSlackChannel = tryStoredRecord(
  SlackChannelRecord,
  "Slack channel",
);

export const readSlackUser = storedRecord(SlackUserRecord, "Slack user");

export const readSlackUsers = storedRecords(SlackUserRecord, "Slack user");

export const readSlackMentions = storedRecords(
  SlackMentionRecord,
  "Slack mention",
);

export const readOrgLink = storedRecord(OrgLinkRecord, "organization link");

export const readOrgLinks = storedRecords(OrgLinkRecord, "organization link");

export const readOnboarding = storedRecord(OnboardingRecord, "onboarding");

export const readOnboardings = storedRecords(OnboardingRecord, "onboarding");

export const readOrgRole = storedRecord(OrgRoleRecord, "organization role");

export const readOrgRoles = storedRecords(OrgRoleRecord, "organization role");

export const readOrgModels = storedRecord(
  OrgModelsRecord,
  "organization models",
);

export const readPullRequest = storedRecord(PullRequestRecord, "pull request");

export const readPullRequests = storedRecords(
  PullRequestRecord,
  "pull request",
);

export const tryReadPullRequest = tryStoredRecord(
  PullRequestRecord,
  "pull request",
);

export const readLocalRuns = storedRecord(LocalRunsRecord, "local runs");

export const readHold = storedRecord(HoldRecord, "hold");

export const readHolds = storedRecords(HoldRecord, "hold");

export const readBoards = storedRecords(BoardRecord, "board");

export const readBoardItems = storedRecords(BoardItemRecord, "board item");

export const readCheckinItem = storedRecord(CheckinItemRecord, "check-in item");

export const readRepository = storedRecord(RepositoryRecord, "repository");

export const tryReadRepository = tryStoredRecord(
  RepositoryRecord,
  "repository",
);

export const readOrgWorkflows = storedRecord(
  OrgWorkflowsRecord,
  "organization workflows",
);
