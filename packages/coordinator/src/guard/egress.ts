import type { RunGuardInfo } from "@kado/protocol";
import { isAwsEgressName } from "../egress/aws";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { RepositoryReader } from "../substrate/types/common";
import type { WorkerRecord } from "../substrate/types/org";
import { orgOf } from "../substrate/utils/strings";
import { poolOwners } from "../pools/counts";
import { listOwners } from "../pools/owners";

const collectQaOrigins = (qa?: {
  readonly origins?: Array<string>;
  readonly targets?: Array<{ readonly origin?: string }>;
}): Array<string> => [
  ...new Set([
    ...(qa?.origins ?? []),
    ...(qa?.targets ?? []).flatMap((t) => t.origin ?? []),
  ]),
];

const filterAwsEgress = (hosts?: ReadonlyArray<string>): Array<string> =>
  (hosts ?? []).filter((h) => !isAwsEgressName(h));

const relatedRepositories = (
  related?: ReadonlyArray<{ readonly repository: string }>,
): Array<string> => (related ?? []).map((r) => r.repository);

export const runGuardInfo = async (
  ctx: CoordinatorContext,
  assignment: { readonly repository: string },
  readRepository: RepositoryReader,
): Promise<RunGuardInfo> => {
  const settings = (await readRepository(assignment.repository))?.settings;

  const scope = await ctx.kadoOrgs.kadoOrgFor({
    githubOwner: orgOf(assignment.repository),
  });

  return {
    related: relatedRepositories(settings?.related),
    egress: filterAwsEgress(scope.egress),
    qaOrigins: collectQaOrigins(settings?.qa),
  };
};

export const egressForOwners = async (
  ctx: CoordinatorContext,
  owners: ReadonlyArray<string>,
): Promise<Array<string>> => {
  const uniqueOwners = [...new Set(owners.map((o) => o.toLowerCase()))];

  const scopes = await Promise.all(
    uniqueOwners.map((githubOwner) => ctx.kadoOrgs.kadoOrgFor({ githubOwner })),
  );

  const hosts = scopes.flatMap((scope) => filterAwsEgress(scope.egress));

  return [...new Set(hosts)].toSorted();
};

const unpooledOwners = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  owners: ReadonlyArray<string>,
): Promise<Array<string>> => {
  const pooled = new Set(
    (await listOwners(ctx)).map((o) => o.owner.toLowerCase()),
  );

  return [...owners, ...(worker.conversationsFor ?? [])].filter(
    (o) => !pooled.has(o.toLowerCase()),
  );
};

export const workerEgress = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  owners: ReadonlyArray<string> = [],
): Promise<Array<string>> => {
  const pool = worker.poolId ?? worker.memberOf;

  const served = pool
    ? await poolOwners(ctx, pool)
    : await unpooledOwners(ctx, worker, owners);

  return egressForOwners(ctx, served);
};
