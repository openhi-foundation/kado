import { organization, execution } from "./groups/methods";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { AssignmentSkills } from "@kado/protocol";
import type { ArtifactStore } from "../../artifacts";
import { Guard } from "../../guard/module";
import { Checkins } from "../../checkins/module";
import { KadoOrgs } from "../../kado-orgs";
import type { KadoOrgScope } from "../../kado-orgs";
import { MigrationRunner } from "../../migrations";
import { EventLog } from "../../ocel";
import { Pools } from "../../pools/module";
import { RoleCatalog } from "../../roles";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type {
  CoordinatorOptions,
  StoredAttachment,
} from "../../substrate/types/common";
import type { WorkerRecord } from "../../substrate/types/org";
import {
  mergeBaseRoles,
  resolveCoordinatorConfig,
} from "../../substrate/middleware/context";
import type {
  LabelReader,
  WiredCoordinatorContext,
} from "../../substrate/middleware/context";
import { logApproval as runLogApproval } from "../../substrate/middleware/ocel";
import { scanType as runScanType } from "../../substrate/middleware/store";
import type { StoredTableItem } from "../../substrate/middleware/store";
import { orgOf } from "../../substrate/utils/strings";
import { scopeByPk as resolveScopeByPk } from "../domains/orgs/accounts";
import { orgFiles as fetchOrgFiles } from "../domains/orgs/roles";
import { attachmentBytes as readAttachmentBytes } from "../domains/artifacts/uploads";

export class Coordinator {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;
  private readonly artifacts: ArtifactStore;
  private readonly ctx: WiredCoordinatorContext;
  /** Kado orgs, their connections, and which one an account belongs to. */
  public readonly kadoOrgs: KadoOrgs;
  /** Versioned data migrations and their state. */
  public readonly migrations: MigrationRunner;
  /** Run and card events, exported as an OCEL 2.0 log. */
  public readonly events: EventLog;
  public readonly guard: Guard;
  public readonly checkins: Checkins;
  /** Cloud worker pools, owner routing, and pool capacity/drinking views. */
  public readonly pools: Pools;

  private labelReader?: LabelReader;

  public constructor(options: CoordinatorOptions) {
    const config = resolveCoordinatorConfig(options);
    const baseRoles = mergeBaseRoles(options.productRoles);

    this.client = config.client;
    this.tableName = config.tableName;
    this.artifacts = config.artifacts;
    this.kadoOrgs = new KadoOrgs(this.client, this.tableName, config.now);
    this.events = new EventLog(this.client, this.tableName, config.now);
    this.migrations = new MigrationRunner(
      this.client,
      this.tableName,
      undefined,
      config.now,
    );

    this.ctx = {
      ...config,
      kadoOrgs: this.kadoOrgs,
      events: this.events,
      roles: new RoleCatalog(
        async (pk) =>
          fetchOrgFiles(this.ctx, await resolveScopeByPk(this.ctx, pk)),
        undefined,
        undefined,
        baseRoles,
      ),
      baseRoles,
      getLabelReader: () => this.labelReader,
      openIndexBackfilled: {},
      readTask: (taskId) => this.getTask(taskId),
      readAssignment: (assignmentId) => this.getAssignment(assignmentId),
      readOrgSettings: (owner, scope) => this.getOrgSettings(owner, scope),
      readRepository: (name) => this.getRepository(name),
    };
    this.guard = new Guard(this.ctx);
    this.checkins = new Checkins(this.ctx);
    this.pools = new Pools(this.ctx);
  }

  public kadoOrgFor(q: { githubOwner: string }): Promise<KadoOrgScope>;
  public kadoOrgFor(q: { id: string }): Promise<KadoOrgScope>;
  public kadoOrgFor(q: {
    slackTeam: string;
  }): Promise<KadoOrgScope | undefined>;
  public kadoOrgFor(q: {
    githubOwner?: string;
    slackTeam?: string;
    id?: string;
  }): Promise<KadoOrgScope | undefined> {
    return this.kadoOrgs.kadoOrgFor(q);
  }

  /**
   * The organization skill library a worker projects into a run. The
   * assignment's repository names the org; reference-only skills stay
   * out, because a worker never fetches a bundle from the network.
   */
  public async assignmentSkills(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<AssignmentSkills> {
    const assignment = await this.leased(worker, assignmentId);

    if (!assignment.repository) {
      return { skills: [] };
    }

    const owner = orgOf(assignment.repository);
    const skills = await this.listOrgSkills(owner);

    return {
      skills: skills.filter((skill) => skill.source.kind === "inline"),
    };
  }

  /** A saved image's bytes, to show a model. */
  public attachmentBytes(attachment: StoredAttachment): Promise<Buffer> {
    return readAttachmentBytes(this.artifacts, attachment);
  }

  /** How to read a card's current labels; set where GitHub is reachable. */
  public withLabelReader(reader: LabelReader | undefined): this {
    this.labelReader = reader;

    return this;
  }

  /* ---------------------------------------------------------------------- */
  /* OCEL event log                                                         */
  /* ---------------------------------------------------------------------- */

  protected logApproval(assignment: AssignmentRecord, by: string | undefined) {
    return runLogApproval(this.ctx, assignment, by);
  }

  protected scanType(type: string): Promise<Array<StoredTableItem>> {
    return runScanType(this.ctx, type);
  }
}

type OrganizationMethods = typeof organization;

type ExecutionMethods = typeof execution;

// Keep the augmentation and its implementation inseparable for every importer.
declare module "./core" {
  interface Coordinator extends OrganizationMethods, ExecutionMethods {}
}

// Keep class descriptors and dynamic dispatch through the instance.
for (const [name, value] of Object.entries({ ...organization, ...execution })) {
  Object.defineProperty(Coordinator.prototype, name, {
    value,
    writable: true,
    configurable: true,
  });
}
