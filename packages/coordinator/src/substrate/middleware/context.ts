import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { RateLookup, RoleDefinition } from "@kado/protocol";
import { BUILT_IN_ROLES } from "@kado/protocol";
import type { ArtifactStore } from "../../artifacts";
import { DEFAULT_MONTHLY_CAP_USD } from "../utils/strings";
import type { KadoOrgs } from "../../kado-orgs";
import type { EventLog } from "../../ocel";
import type { AuditHook } from "../../regulated";
import type { RoleCatalog } from "../../roles";
import type { AssignmentRecord } from "../types/assignment";
import type {
  CoordinatorOptions,
  OrgSettingsReader,
  RepositoryReader,
} from "../types/common";
import type { TaskRecord } from "../types/task";
import { DEFAULT_IDLE_POLL_MS, DEFAULT_LEASE_MS } from "../utils/dynamo";
import type { StoredTableItem } from "./store";

export type LabelReader = (
  context: StoredTableItem,
) => Promise<ReadonlyArray<string> | undefined>;

export interface CoordinatorStoreDeps {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly now: () => Date;
}

export interface CoordinatorAuditDeps {
  readonly now: () => Date;
  readonly audit?: AuditHook;
  readonly protectedData: boolean;
}

export interface CoordinatorContext
  extends CoordinatorStoreDeps, CoordinatorAuditDeps {
  readonly artifacts: ArtifactStore;
  readonly leaseMs: number;
  readonly idlePollMs: number;
  readonly defaultCapUsd: number;
  readonly rates?: RateLookup;
  readonly kadoOrgs: KadoOrgs;
  readonly events: EventLog;
  readonly roles: RoleCatalog;
  readonly baseRoles: ReadonlyArray<RoleDefinition>;
  readonly getLabelReader?: () => LabelReader | undefined;
  readonly openIndexBackfilled?: { current?: Promise<void> };
  readonly readTask?: (taskId: string) => Promise<TaskRecord | undefined>;
  readonly readAssignment?: (
    assignmentId: string,
  ) => Promise<AssignmentRecord | undefined>;
  readonly readOrgSettings?: OrgSettingsReader;
  readonly readRepository?: RepositoryReader;
}

/** The coordinator supplies these readers so modules honor audited reads and overrides. */
export type WiredCoordinatorContext = CoordinatorContext &
  Required<Pick<CoordinatorContext, "readAssignment" | "readRepository">>;

export const resolveCoordinatorConfig = (options: CoordinatorOptions) => ({
  client: options.client,
  tableName: options.tableName,
  artifacts: options.artifacts,
  leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS,
  idlePollMs: options.idlePollMs ?? DEFAULT_IDLE_POLL_MS,
  now: options.now ?? (() => new Date()),
  defaultCapUsd: options.defaultMonthlyCapUsd ?? DEFAULT_MONTHLY_CAP_USD,
  rates: options.rates,
  audit: options.audit,
  protectedData: Boolean(options.protectedData),
});

const claimRoleName = (taken: Set<string>, role: RoleDefinition): void => {
  if (taken.has(role.name)) {
    throw new Error(
      `product role ${role.name} clashes with a built-in or another product role`,
    );
  }

  taken.add(role.name);
};

export const mergeBaseRoles = (
  productRoles: ReadonlyArray<RoleDefinition> = [],
): ReadonlyArray<RoleDefinition> => {
  const taken = new Set(BUILT_IN_ROLES.map((r) => r.name));

  for (const role of productRoles) {
    claimRoleName(taken, role);
  }

  return [...BUILT_IN_ROLES, ...productRoles];
};
