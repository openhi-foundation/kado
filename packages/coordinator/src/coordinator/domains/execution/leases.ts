import { labelsAskForBrowser } from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import { textValue } from "../../../text";
import { auditStore } from "../../../substrate/middleware/audit";
import type {
  CoordinatorContext,
  LabelReader,
} from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { RepositoryReader } from "../../../substrate/types/common";
import type { WorkerRecord } from "../../../substrate/types/org";
import { getRepository } from "../repositories/store";
import { getAssignment } from "../tasks/queries";
import { isOwnedActiveLease } from "./fencing";

export const requireActiveLease = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<AssignmentRecord> => {
  const assignment = await getAssignment(ctx, assignmentId);

  if (
    !assignment ||
    !isOwnedActiveLease(assignment, worker.workerId, ctx.now())
  ) {
    throw new CoordinatorError(
      "not_found",
      "no such assignment for this worker",
    );
  }

  return assignment;
};

export const leased = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<AssignmentRecord> => {
  await auditStore(ctx, {
    store: "leases",
    action: "read",
    operation: "leased",
    owner: "*",
    subject: assignmentId,
  });

  return requireActiveLease(ctx, worker, assignmentId);
};

const readLiveLabels = async (
  reader: LabelReader,
  context: StoredTableItem,
  fallback: string,
): Promise<string> => {
  try {
    const labels = await reader(context);

    return labels ? labels.join(", ") : fallback;
  } catch {
    return fallback;
  }
};

const readContextLabels = (
  ctx: CoordinatorContext,
  context: StoredTableItem | undefined,
  captured: string,
): Promise<string> => {
  const reader = ctx.getLabelReader?.();

  return reader && context
    ? readLiveLabels(reader, context, captured)
    : Promise.resolve(captured);
};

export const currentLabels = (
  ctx: CoordinatorContext,
  source: { readonly context?: StoredTableItem },
): Promise<string> =>
  readContextLabels(
    ctx,
    source.context,
    textValue.parse(source.context?.issueLabels ?? ""),
  );

const hasQaOrigins = (origins?: ReadonlyArray<string>) =>
  Boolean(origins && origins.length > 0);

const readQaSettings = async (
  readRepository: RepositoryReader,
  repository: string,
) => {
  const repo = await readRepository(repository);
  const qa = repo?.settings?.qa;

  return hasQaOrigins(qa?.origins) ? qa : undefined;
};

const isCodeKind = (kind?: string) => !kind || kind === "code";

export const buildGetsBrowser = async (
  ctx: CoordinatorContext,
  assignment: {
    readonly kind?: string;
    readonly repository: string;
    readonly source: { readonly context?: StoredTableItem };
  },
  readRepository: RepositoryReader = (name) => getRepository(ctx, name),
): Promise<boolean> => {
  if (!isCodeKind(assignment.kind)) {
    return false;
  }

  const qa = await readQaSettings(readRepository, assignment.repository);

  if (!qa) {
    return false;
  }

  return qa.browserForBuilds
    ? true
    : labelsAskForBrowser(await currentLabels(ctx, assignment.source));
};

const assertQaAllowed = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignment: AssignmentRecord,
): Promise<void> => {
  if (assignment.kind !== "qa" && !(await buildGetsBrowser(ctx, assignment))) {
    throw new CoordinatorError(
      "forbidden",
      "only QA runs and builds that ask for the browser get logins",
    );
  }

  if (!worker.poolId) {
    throw new CoordinatorError(
      "forbidden",
      "only Kado's cloud workers get logins",
    );
  }
};

export const leasedQa = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<AssignmentRecord> => {
  await auditStore(ctx, {
    store: "leases",
    action: "read",
    operation: "leasedQa",
    owner: "*",
    subject: assignmentId,
  });

  const assignment = await requireActiveLease(ctx, worker, assignmentId);
  await assertQaAllowed(ctx, worker, assignment);

  return assignment;
};
