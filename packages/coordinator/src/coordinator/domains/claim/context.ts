import type {
  ClaimRequest,
  ModelSize,
  OrgSettings,
  OrgSpend,
} from "@kado/protocol";
import type { KadoOrgScope } from "../../../kado-orgs";
import type { capabilitiesOf, pickRun, roleOfWork } from "../../../roles";
import type { ResolvedLoopAndHooks } from "../../../workflows/agent-loop-config";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type {
  OrgSettingsReader,
  RepositoryReader,
  RepositoryRecord,
} from "../../../substrate/types/common";
import type { PoolRecord, WorkerRecord } from "../../../substrate/types/org";
import { memoizePromise } from "../../../substrate/utils/dynamo";
import { getOrgSettings } from "../budget/spend-view";
import { getRepository } from "../repositories/store";
import { localAvailableIn } from "../workers/head-start";
import { getLocalRuns } from "../workers/local-runs";

export const createClaimCaches = (ctx: CoordinatorContext, poolId?: string) => {
  const stopped = new Map<string, Promise<boolean>>();
  const waiting = new Map<ModelSize, Promise<boolean>>();
  const orgSettingsCache = new Map<string, Promise<OrgSettings>>();
  const repoCache = new Map<string, Promise<RepositoryRecord | undefined>>();

  const loadOrgSettings: OrgSettingsReader =
    ctx.readOrgSettings ??
    ((owner, scope) => getOrgSettings(ctx, owner, scope));

  const loadRepository: RepositoryReader =
    ctx.readRepository ?? ((repo) => getRepository(ctx, repo));

  const readOrgSettings: OrgSettingsReader = async (
    owner: string,
    resolvedScope?: KadoOrgScope,
  ): Promise<OrgSettings> => {
    const scope =
      resolvedScope ?? (await ctx.kadoOrgs.kadoOrgFor({ githubOwner: owner }));

    return memoizePromise(orgSettingsCache, scope.pk, () =>
      loadOrgSettings(scope.id, scope),
    );
  };

  const readRepository: RepositoryReader = (repository: string) =>
    memoizePromise(repoCache, repository.toLowerCase(), () =>
      loadRepository(repository),
    );

  return {
    budgets: new Map<string, OrgSpend>(),
    localStopped: (repository: string) =>
      memoizePromise(stopped, repository.toLowerCase(), () =>
        getLocalRuns(ctx, repository).then((r) => Boolean(r?.stoppedAt)),
      ),
    localWaiting: (needed: ModelSize) =>
      memoizePromise(waiting, needed, () =>
        poolId ? localAvailableIn(ctx, poolId, needed) : Promise.resolve(false),
      ),
    readOrgSettings,
    readRepository,
  };
};

export interface ClaimContext {
  readonly deps: CoordinatorContext;
  readonly worker: WorkerRecord;
  readonly request: ClaimRequest;
  readonly asked: ClaimRequest;
  readonly pool: PoolRecord | undefined;
  readonly poolId: string | undefined;
  readonly member: string | undefined;
  readonly able: ReturnType<typeof capabilitiesOf>;
  readonly caches: ReturnType<typeof createClaimCaches>;
  readonly roomForOther: () => Promise<boolean>;
}

export interface CandidateSelection {
  readonly candidate: AssignmentRecord;
  readonly rawItem: StoredTableItem;
  readonly reached: OrgSpend | undefined;
  readonly tier: ModelSize | undefined;
  readonly model: string | undefined;
  readonly role: ReturnType<typeof roleOfWork>;
  readonly picked: NonNullable<ReturnType<typeof pickRun>>;
  readonly runModel: string | undefined;
  readonly loopAndHooks: ResolvedLoopAndHooks;
}
