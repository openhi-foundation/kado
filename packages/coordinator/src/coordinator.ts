export {
  DRINKING_PER_WORKER,
  SourceRef,
  StoredAttachment,
  WorkspaceChanges,
  WorkspaceRepository,
  type CoordinatorOptions,
  type Drinking,
  type RepositoryRecord,
  type WorkKind,
} from "./substrate/types/common";

export {
  AssignmentRecord,
  MAX_LOST_ATTEMPTS,
  MAX_TIME_LIMIT_HANDBACKS,
  SENIOR_TAKEOVER,
  STEERING_OVERFLOW_AUTHOR,
  SteeringRecord,
  type AddAssignmentInput,
} from "./substrate/types/assignment";

export { AttemptRecord } from "./substrate/types/attempt";

export {
  CreateTaskInput,
  OutboxRecord,
  TaskRecord,
  UrgentRecord,
  WaitingRecord,
  type CreateTaskResult,
} from "./substrate/types/task";

export {
  LocalRunsRecord,
  OrgLinkRecord,
  OrgModelsRecord,
  OrgRoleRecord,
  OwnerRecord,
  PoolRecord,
  PoolResources,
  WorkerRecord,
  type OrgWorkflowsRecord,
} from "./substrate/types/org";

export { HeldRecord, HeldWhere, type HeldSend } from "./substrate/types/guard";

export {
  CheckinItemRecord,
  MAX_CHANNEL_NOTES,
  MAX_CHANNEL_NOTE_CHARS,
  OnboardingRecord,
  ProposalRecord,
  SlackChannelRecord,
  SlackMentionRecord,
  SlackUserRecord,
  SlackWorkspaceRecord,
  type ChannelNote,
  type SlackMention,
} from "./substrate/types/slack";

export {
  BoardItemRecord,
  BoardRecord,
  HoldReason,
  HoldRecord,
  ResolvedBoard,
} from "./substrate/types/boards";

export {
  Feedback,
  FixRecord,
  FollowUpRecord,
  JuniorPullRecord,
  LeadPullRecord,
  PullRequestRecord,
} from "./substrate/types/github";

export {
  boardName,
  conversationsOf,
  poolForSize,
  qaConversation,
  sourceConfig,
  taskSize,
} from "./substrate/utils/source";

export {
  carryOver,
  juniorFailure,
  takeoverInstructions,
} from "./substrate/utils/takeover";

export { Coordinator } from "./coordinator/facade/core";
