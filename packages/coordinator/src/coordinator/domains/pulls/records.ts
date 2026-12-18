import type { ModelReport } from "@kado/protocol";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { buildModelReport } from "../../../model-report";
import { key, openPullIndex } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import {
  cardRef,
  logEvent,
  pullRef,
  requesterRefs,
} from "../../../substrate/middleware/ocel";
import { scanType } from "../../../substrate/middleware/store";
import type {
  FixRecord,
  FollowUpRecord,
  JuniorPullRecord,
  LeadPullRecord,
  PullRequestRecord,
} from "../../../substrate/types/github";
import {
  readAssignments,
  readPullRequest,
  readPullRequests,
} from "../../../substrate/types/readers";
import { getItem } from "../../../substrate/utils/dynamo";
import { scopeOf } from "../orgs/accounts";
import { getTask } from "../tasks/queries";

export interface PullRequestPatch {
  readonly installationId?: number;
  readonly applied?: PullRequestRecord["applied"] | null;
  readonly readyFailure?: PullRequestRecord["readyFailure"] | null;
  readonly fix?: FixRecord | null;
  readonly followUp?: FollowUpRecord | null;
  readonly reviewRequested?: PullRequestRecord["reviewRequested"];
  readonly junior?: JuniorPullRecord | null;
  readonly lead?: LeadPullRecord | null;
  readonly preview?: PullRequestRecord["preview"];
  readonly checksFirstTry?: boolean;
  readonly done?: boolean;
  readonly mergedAt?: string;
  readonly unverified?: ReadonlyArray<string> | null;
}

export const getPullRequest = async (
  ctx: CoordinatorContext,
  repository: string,
  number: number,
): Promise<PullRequestRecord | undefined> => {
  const Item = await getItem(ctx, key.pullRequest(repository, number));

  return Item ? readPullRequest(Item) : undefined;
};

export const putPullRequest = async (
  ctx: CoordinatorContext,
  record: PullRequestRecord,
): Promise<void> => {
  const base = {
    ...key.pullRequest(record.repository, record.number),
    type: "pull_request",
    ...record,
  };

  const item = record.done
    ? base
    : { ...base, ...openPullIndex(record.repository, record.number) };

  const readTask = ctx.readTask ?? ((id: string) => getTask(ctx, id));

  await ctx.client.send(
    new PutCommand({ TableName: ctx.tableName, Item: item }),
  );
  await logEvent(ctx.events, orgOf(record.repository), async () => ({
    id: `pull_request_opened:${record.repository.toLowerCase()}#${record.number}`,
    type: "pull_request_opened",
    time: record.openedAt ?? ctx.now().toISOString(),
    objects: [
      pullRef(record.repository, record.number),
      await cardRef(readTask, record.taskId),
      ...(await requesterRefs(readTask, record.taskId)),
    ],
  }));
};

export const modelReport = async (
  ctx: CoordinatorContext,
  org: string,
): Promise<ModelReport> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "modelReport",
    owner: org,
  });

  const scope = await scopeOf(ctx, org);
  const owners = new Set(scope.githubOrgs.map((o) => o.toLowerCase()));

  const prs = readPullRequests(await scanType(ctx, "pull_request")).filter(
    (p) => owners.has(orgOf(p.repository)),
  );

  const tasks = new Set(prs.map((p) => p.taskId));

  const assignments = readAssignments(await scanType(ctx, "assignment")).filter(
    (a) => tasks.has(a.taskId),
  );

  return { org: scope.id, models: buildModelReport(prs, assignments) };
};
