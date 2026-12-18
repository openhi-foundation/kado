import type { ResultRequest } from "@kado/protocol";
import { LOCAL_AGENT } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isOwnUpload } from "../../../screenshots";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { WorkspaceChanges } from "../../../substrate/types/common";
import { recordLocalOutcome } from "../workers/local-runs";
import type { FinishedResult, UploadedCommits } from "./types";

type CommitPayload =
  | NonNullable<ResultRequest["commits"]>
  | Omit<NonNullable<ResultRequest["workspaceCommits"]>[number], "repository">;

type WorkspaceUpload = NonNullable<ResultRequest["workspaceCommits"]>[number];

export interface CommitKeys {
  readonly bundle: string;
  readonly changes: string;
}

export function putCommitPair(
  ctx: CoordinatorContext,
  keys: CommitKeys,
  payload: CommitPayload & { readonly bundleBase64: string },
): Promise<{ readonly commitsRef: string; readonly changesRef: string }>;
export function putCommitPair(
  ctx: CoordinatorContext,
  keys: CommitKeys,
  payload: CommitPayload,
): Promise<{ readonly commitsRef?: string; readonly changesRef: string }>;
/**
 * Store the changes and, when one was made, its git bundle. A bundle that
 * wasn't sent is not replaced with an empty one: `commitsRef` stays unset so
 * no reader can mistake zero bytes for a resumable bundle.
 */
export async function putCommitPair(
  ctx: CoordinatorContext,
  keys: CommitKeys,
  { bundleBase64, ...changes }: CommitPayload,
): Promise<{ readonly commitsRef?: string; readonly changesRef: string }> {
  const changesPut = ctx.artifacts.put(
    keys.changes,
    Buffer.from(JSON.stringify(changes)),
  );
  if (bundleBase64 === undefined) {
    return { changesRef: await changesPut };
  }

  const [commitsRef, changesRef] = await Promise.all([
    ctx.artifacts.put(keys.bundle, Buffer.from(bundleBase64, "base64")),
    changesPut,
  ]);

  return { commitsRef, changesRef };
}

export const uploadWorkspaceBundle = async (
  ctx: CoordinatorContext,
  args: {
    readonly keysFor: (slug: string) => CommitKeys;
    readonly upload: WorkspaceUpload;
  },
): Promise<WorkspaceChanges> => {
  const { repository, ...commit } = args.upload;
  const slug = repository.replaceAll(/[^\w.-]/g, "_");

  const { commitsRef, changesRef } = await putCommitPair(
    ctx,
    args.keysFor(slug),
    commit,
  );

  return {
    repository,
    commitsRef,
    changesRef,
    baseSha: commit.baseSha,
    headSha: commit.headSha,
    branch: commit.branch,
  };
};

export const uploadAttemptArtifacts = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  result: FinishedResult,
): Promise<UploadedCommits> => {
  const base = `${assignmentId}/${result.attemptId}`;

  const primary = result.commits
    ? await putCommitPair(
        ctx,
        { bundle: `bundles/${base}.bundle`, changes: `changes/${base}.json` },
        result.commits,
      )
    : {};

  const workspaceChanges = await Promise.all(
    (result.workspaceCommits ?? []).map((upload) =>
      uploadWorkspaceBundle(ctx, {
        keysFor: (slug) => ({
          bundle: `bundles/${base}/${slug}.bundle`,
          changes: `changes/${base}/${slug}.json`,
        }),
        upload,
      }),
    ),
  );

  return { ...primary, workspaceChanges };
};

export const filterScreenshots = (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  result: FinishedResult,
) => {
  const allowed =
    assignment.kind === "qa" || (assignment.kind ?? "code") === "code";

  if (!allowed) {
    return [];
  }

  const prefix = ctx.artifacts.uploadPrefix(assignment.assignmentId);

  return (result.screenshots ?? []).filter((s) => isOwnUpload(s.ref, prefix));
};

const resolveLocalOutcomeEntry = (
  assignment: AssignmentRecord,
  outcome: ResultRequest["outcome"],
  takeover: string | undefined,
) => {
  if (takeover) {
    return { ok: false, reason: takeover };
  }

  const isPrChange =
    outcome.kind === "changes" &&
    Boolean(assignment.source.context?.pullNumber);

  return isPrChange ? { ok: true, reason: "a run on its PR" } : undefined;
};

export const maybeRecordLocalOutcome = async (
  ctx: CoordinatorContext,
  args: {
    readonly assignment: AssignmentRecord;
    readonly outcome: ResultRequest["outcome"];
    readonly takeover: string | undefined;
  },
): Promise<void> => {
  if (args.assignment.leaseAgent !== LOCAL_AGENT) {
    return;
  }

  const entry = resolveLocalOutcomeEntry(
    args.assignment,
    args.outcome,
    args.takeover,
  );

  if (!entry) {
    return;
  }

  try {
    await recordLocalOutcome(ctx, args.assignment.repository, {
      ...entry,
      ref: args.assignment.assignmentId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    process.stderr.write(
      `${JSON.stringify({ msg: "kado.local_outcome_record_failed", repository: args.assignment.repository, assignmentId: args.assignment.assignmentId, error: message })}\n`,
    );
  }
};

export const markAbandoned = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  attemptId: string,
): Promise<void> => {
  await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.attempt(assignmentId, attemptId),
      UpdateExpression: "SET abandonedAt = if_not_exists(abandonedAt, :now)",
      ExpressionAttributeValues: { ":now": ctx.now().toISOString() },
    }),
  );
};
