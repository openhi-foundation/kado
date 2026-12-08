import {
  egressAllowlist,
  checkCompatibility,
  ClaimRequest,
  EnrollRequest,
  EventsRequest,
  HEADERS,
  LeaseRef,
  StartRequest,
  MIN_SUPPORTED_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  PoolAssignment,
  TaskSize,
  PoolId,
  PoolSettings,
  ReconcileRequest,
  BoardName,
  BoardSettings,
  RepositoryName,
  RepositorySettings,
  OrgSettings,
  ModelCatalog,
  ResultRequest,
  SessionUpload,
  WaitRequest,
  GuardReviewRequest,
  type GuardReview,
  SlackChannelId,
  SlackChannelSettings,
  SlackTeamId,
  SlackWorkspaceSettings,
  AddNoteRequest,
  Login,
  RepoName,
  SetSecretRequest,
  WorkerMembership,
  DeviceStartRequest,
  DeviceTokenRequest,
  JoinRequestBody,
  ApproveJoinBody,
  RoleName,
  SetOrgModelsRequest,
  SetOrgWorkflowsRequest,
  SetRoleRequest,
  softwareDelivery,
  ASSIGNMENT_STATES,
  ConnectionProvider,
  ConnectRequest,
  FigmaWriteScope,
  CreateKadoOrgRequest,
  type AssignmentState,
} from "@kado/protocol";
import { z } from "zod";
import type { CliAccess, Session } from "./access";
import type { AssistantToolHost } from "./assistant/host";
import type { CheckoutProvider } from "./checkout";
import type { CliChat } from "./cli-chat";
import type { ContextNest } from "./contextnest";
import type {
  AssignmentRecord,
  Coordinator,
  WorkerRecord,
} from "./coordinator";
import { CoordinatorError } from "./errors";
import type { GitHubBoards } from "./github/boards";
import { safeEqual } from "./ids";
import {
  isReply,
  type IngressEnvelope,
  type IntegrationRegistry,
} from "./ingress";
import type { MemberCheck } from "./memory";
import type { OrgMemoryProvider } from "./memory-provider";
import { secretName, type SecretStore } from "./secrets";

export const COORDINATOR_VERSION = "0.1.0";

export interface HttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | undefined>;
  readonly body?: string;
  readonly query?: Record<string, string | undefined>;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: unknown;
  /** Extra headers, such as a redirect's location or an HTML content type. */
  readonly headers?: Record<string, string>;
}

export interface IngressQueue {
  send(envelope: IngressEnvelope): Promise<void>;
}

/** Registers an operator-token route; what `RouterOptions.routes` is given. */
export type AdminRoutes = (
  method: string,
  path: string,
  handler: (
    request: HttpRequest,
    params: Record<string, string>,
  ) => Promise<unknown>,
) => void;

export interface RouterOptions {
  readonly coordinator: Coordinator;
  /** Resolves the operator token; read lazily so Lambda can cache it. */
  readonly adminToken: () => Promise<string>;
  readonly integrations?: IntegrationRegistry;
  readonly ingressQueue?: IngressQueue;
  /** Issues read-only checkouts to cloud workers. */
  readonly checkout?: CheckoutProvider;
  /** Project boards Kado follows, once GitHub is connected. */
  readonly boards?: GitHubBoards;
  /** The assistant's tools, for agents answering a conversation turn. */
  readonly assistantTools?: AssistantToolHost;
  /** Tests and reads ContextNest nests, once the installation has a secret store for their keys. */
  readonly contextnest?: ContextNest;
  /** What Kado knows about each organization. */
  readonly memory?: OrgMemoryProvider;
  /** Whether a login is still an organization member, once GitHub is connected. */
  readonly members?: MemberCheck;
  /** Logins QA runs may use, by organization. */
  readonly secrets?: SecretStore;
  /** People signing in from the CLI and putting computers in pools. */
  readonly access?: CliAccess;
  /** `kado chat`: the assistant, for a person signed in from a terminal. */
  readonly chat?: CliChat;
  /**
   * The guard's reviewer, for an agent's tool call the worker's rules
   * passed but that leaves the task. Absent, a person decides.
   */
  /**
   * Memory providers this installation keeps itself, with no connection to
   * make (a hosted build's own). An org can pick one at once.
   */
  readonly builtInMemory?: ReadonlyArray<string>;
  /** Adds admin routes of an installation's own, such as a hosted build's. */
  readonly routes?: (admin: AdminRoutes) => void;
  readonly guardReviewer?: (
    assignment: AssignmentRecord,
    request: GuardReviewRequest,
  ) => Promise<GuardReview>;
}

const ChatBody = z.object({
  message: z.string().max(20_000).optional(),
  org: z.string().min(1).max(100),
  conversationId: z.string().min(1).max(100).optional(),
  confirm: z.array(z.string().min(1).max(100)).max(20).optional(),
});

const CreateTaskBody = z.object({
  deliveryId: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  instructions: z.string().max(100_000),
  repository: z.string().min(1),
  baseRef: z.string().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  agentProfile: z.string().optional(),
  workspace: z
    .array(
      z.object({
        repository: z.string().min(1),
        baseRef: z.string().default("HEAD"),
        note: z.string().default(""),
      }),
    )
    .max(10)
    .optional(),
});

const GrantBody = z.object({
  ttlMinutes: z.number().int().min(1).max(1440).optional(),
});

type Handler = (
  request: HttpRequest,
  params: Record<string, string>,
) => Promise<HttpResponse>;

interface Route {
  readonly method: string;
  readonly pattern: RegExp;
  readonly names: Array<string>;
  readonly handler: Handler;
}

/** A repository with its owner, as an agent's `gh` names it. */
const FullRepoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, "a repository as owner/name");

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The repositories a run may read on GitHub: its task's, then the rest of
 * its workspace, each once.
 */
export const runRepositories = (assignment: {
  readonly repository: string;
  readonly workspace?: ReadonlyArray<{ readonly repository: string }>;
}): Array<string> =>
  [
    assignment.repository,
    ...(assignment.workspace ?? []).map((w) => w.repository),
  ].filter((r, i, all) => all.findIndex((o) => same(o, r)) === i);

const lowerHeaders = (headers: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );

const bearer = (headers: Record<string, string | undefined>) => {
  const value = headers[HEADERS.authorization];
  return value?.startsWith("Bearer ") ? value.slice(7) : undefined;
};

const parseBody = <T>(schema: z.ZodType<T>, body: string | undefined): T => {
  let json: unknown;
  try {
    json = body ? JSON.parse(body) : {};
  } catch {
    throw new CoordinatorError("bad_request", "body is not valid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new CoordinatorError(
      "bad_request",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
        .join("; "),
    );
  }
  return parsed.data;
};

/**
 * The coordinator's HTTP surface, independent of Lambda so the same routes
 * serve a local installation.
 */
/** The storage reference a body sent as `{ "$upload": ref }` points at. */
const uploadedRef = (body: string | undefined): string | undefined => {
  if (!body || body.length > 2_000 || !body.includes("$upload")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    return Object.keys(parsed).length === 1 &&
      typeof parsed.$upload === "string"
      ? parsed.$upload
      : undefined;
  } catch {
    return undefined;
  }
};

/** Where people reach this installation, from the request that came in. */
export const publicUrl = (request: HttpRequest): string => {
  const host = request.headers.host ?? "localhost";
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto =
    request.headers["x-forwarded-proto"] ?? (local ? "http" : "https");
  return `${proto}://${host}`;
};

const decision = (value: string): boolean => {
  if (value === "approve") return true;
  if (value === "deny") return false;
  throw new CoordinatorError("not_found", "no such route");
};

export class Router {
  private readonly routes: Array<Route> = [];

  public constructor(private readonly options: RouterOptions) {
    const c = options.coordinator;
    options.routes?.((method, path, handler) =>
      this.admin(method, path, handler),
    );

    this.add("GET", "/v1/health", async () => ({
      status: 200,
      body: {
        ok: true,
        protocol: {
          min: MIN_SUPPORTED_PROTOCOL_VERSION,
          max: PROTOCOL_VERSION,
        },
        coordinatorVersion: COORDINATOR_VERSION,
      },
    }));

    this.add("POST", "/v1/enroll", async (req) => {
      this.checkProtocol(req);
      const body = parseBody(EnrollRequest, req.body);
      return { status: 201, body: await c.enroll(body) };
    });

    this.worker("POST", "/v1/claim", async (worker, req) => {
      const claimed = await c.claim(worker, parseBody(ClaimRequest, req.body));
      if (!claimed.assignment) return claimed;
      // Kado's containers and pool members clone from checkouts; other
      // laptops use their own clones.
      const clones = worker.kind === "cloud" || Boolean(worker.memberOf);
      if (!clones || !options.checkout) return claimed;
      // Compaction and conversation turns have nothing to check out.
      if (
        claimed.assignment.kind === "compact" ||
        claimed.assignment.kind === "converse"
      ) {
        return claimed;
      }
      // If this fails the claim goes unstarted, and its lease expiry puts the
      // work back in the queue.
      const record = await c.getAssignment(claimed.assignment.assignmentId);
      const checkout = record
        ? await options.checkout.checkout(record)
        : undefined;
      // The workspace's other repositories; one that can't be opened is
      // left out, and the run goes on without it.
      const checkouts = [];
      for (const extra of record?.workspace ?? []) {
        const more = await options.checkout
          .checkoutRepository?.(extra.repository)
          .catch(() => undefined);
        if (more) checkouts.push({ ...more, repository: extra.repository });
      }
      return {
        ...claimed,
        ...(checkout ? { checkout } : {}),
        ...(checkouts.length ? { checkouts } : {}),
      };
    });
    this.worker("POST", "/v1/assignments/:id/start", (worker, req, p) =>
      c.start(worker, p.id, parseBody(StartRequest, req.body)),
    );
    this.worker("POST", "/v1/assignments/:id/heartbeat", (worker, req, p) =>
      c.heartbeat(worker, p.id, parseBody(LeaseRef, req.body)),
    );
    this.worker("POST", "/v1/assignments/:id/events", (worker, req, p) =>
      c.appendEvents(worker, p.id, parseBody(EventsRequest, req.body)),
    );
    this.worker("POST", "/v1/assignments/:id/result", (worker, req, p) =>
      c.reportResult(worker, p.id, parseBody(ResultRequest, req.body)),
    );
    this.worker("POST", "/v1/assignments/:id/reconcile", (worker, req, p) =>
      c.reconcile(worker, p.id, parseBody(ReconcileRequest, req.body)),
    );
    this.worker("POST", "/v1/assignments/:id/wait", async (worker, req, p) => {
      await c.wait(worker, p.id, parseBody(WaitRequest, req.body));
      return { waiting: true };
    });
    this.worker(
      "POST",
      "/v1/assignments/:id/answered",
      async (worker, req, p) => {
        await c.answered(worker, p.id, parseBody(LeaseRef, req.body));
        return { running: true };
      },
    );
    this.worker(
      "POST",
      "/v1/assignments/:id/session",
      async (worker, req, p) => {
        await c.putSession(worker, p.id, parseBody(SessionUpload, req.body));
        return { saved: true };
      },
    );
    this.worker("GET", "/v1/assignments/:id/session", (worker, _req, p) =>
      c.getSession(worker, p.id),
    );
    this.worker("GET", "/v1/assignments/:id/partial", (worker, req, p) => {
      const repository = req.query?.repository;
      if (!repository) {
        throw new CoordinatorError("bad_request", "name the repository");
      }
      return c.getPartial(worker, p.id, repository);
    });
    this.worker(
      "GET",
      "/v1/assignments/:id/attachments/:index",
      (worker, _req, p) => c.getAttachment(worker, p.id, Number(p.index)),
    );
    this.worker("POST", "/v1/assignments/:id/uploads", (worker, _req, p) =>
      c.uploadSlot(worker, p.id),
    );
    // The guard's reviewer, for the worker holding the run's lease.
    this.worker(
      "POST",
      "/v1/assignments/:id/guard/review",
      async (worker, req, p) => {
        const request = parseBody(GuardReviewRequest, req.body);
        const assignment = await c.leased(worker, p.id);
        if (!options.guardReviewer) {
          return {
            verdict: "ask",
            reason: "no reviewer is set up",
          } satisfies GuardReview;
        }
        return options.guardReviewer(assignment, request);
      },
    );
    // A QA run's logins, for the worker holding its lease and no other.
    this.worker(
      "GET",
      "/v1/assignments/:id/secrets",
      async (worker, _req, p) => {
        const assignment = await c.leasedQa(worker, p.id);
        return {
          secrets: options.secrets
            ? await options.secrets.values(assignment.repository.split("/")[0])
            : [],
        };
      },
    );
    this.worker("GET", "/v1/whoami", async (worker) => ({
      workerId: worker.workerId,
      machineName: worker.machineName,
    }));
    // The allowlist for a worker's own egress proxy (a laptop's sidecar):
    // the base list and its Kado orgs' extra hosts.
    this.worker("GET", "/v1/egress", async (worker, req) => ({
      hosts: egressAllowlist(
        await c.workerEgress(
          worker,
          (req.query?.owners ?? "")
            .split(",")
            .map((o) => o.trim())
            .filter(Boolean)
            .slice(0, 50),
        ),
      ),
    }));

    this.admin("POST", "/v1/admin/grants", async (req) =>
      c.createGrant(parseBody(GrantBody, req.body).ttlMinutes),
    );
    this.admin("POST", "/v1/admin/tasks", async (req) => {
      const body = parseBody(CreateTaskBody, req.body);
      return c.createTask({
        ...body,
        source: { kind: "operator", deliveryId: body.deliveryId },
      });
    });
    this.admin("GET", "/v1/admin/assignments", async (req) => {
      const state = req.query?.state;
      if (state && !ASSIGNMENT_STATES.includes(state as AssignmentState)) {
        throw new CoordinatorError("bad_request", `unknown state ${state}`);
      }
      // A run's instructions can be long, and the whole list has to fit in
      // one Lambda response (6 MB): read one run for them.
      const assignments = await c.listAssignments(state as AssignmentState);
      return {
        assignments: assignments.map(
          ({ instructions: _instructions, resume: _resume, ...rest }) => rest,
        ),
      };
    });
    this.admin("GET", "/v1/admin/assignments/:id", (_req, p) =>
      c.describeAssignment(p.id),
    );
    this.admin("POST", "/v1/admin/assignments/:id/cancel", async (_req, p) => ({
      state: await c.requestCancel(p.id),
    }));
    this.admin("POST", "/v1/admin/assignments/:id/requeue", async (_req, p) => {
      await c.requeue(p.id);
      return { state: "queued" };
    });
    this.admin("GET", "/v1/admin/workers", async () => ({
      workers: await c.listWorkers(),
    }));
    this.admin("POST", "/v1/admin/workers/:id/revoke", async (_req, p) => {
      await c.revokeWorker(p.id);
      return { revoked: p.id };
    });
    // An operator adds a computer to a pool, at some levels, or takes it out.
    this.admin("PUT", "/v1/admin/workers/:id/membership", async (req, p) => {
      const { pool, levels, local } = parseBody(WorkerMembership, req.body);
      return c.joinPool(p.id, parseBody(PoolId, JSON.stringify(pool)), {
        levels,
        local,
      });
    });
    this.admin(
      "DELETE",
      "/v1/admin/workers/:id/membership",
      async (_req, p) => {
        await c.leavePool(p.id);
        return { left: p.id };
      },
    );
    this.admin("GET", "/v1/admin/pools", async () => ({
      pools: (await c.listPools()).map(({ resources, ...pool }) => ({
        ...pool,
        provisioned: Boolean(resources.taskDefinitionArn),
        running: resources.running ?? 0,
        checkedAt: resources.checkedAt,
      })),
      owners: await c.listOwners(),
    }));
    this.admin("PUT", "/v1/admin/pools/:id", async (req, p) =>
      c.putPool(
        parseBody(PoolId, JSON.stringify(p.id)),
        parseBody(PoolSettings, req.body),
      ),
    );
    this.admin("DELETE", "/v1/admin/pools/:id", async (_req, p) => {
      await c.removePool(p.id);
      return { removing: p.id };
    });
    this.admin("PUT", "/v1/admin/owners/:owner", async (req, p) => {
      const { pool, size } = parseBody(PoolAssignment, req.body);
      return c.assignOwner(p.owner, pool, size);
    });
    this.admin("DELETE", "/v1/admin/owners/:owner", async (req, p) => {
      const size = req.query?.size ? TaskSize.parse(req.query.size) : undefined;
      await c.unassignOwner(p.owner, size);
      return { unassigned: p.owner, ...(size ? { size } : {}) };
    });
    this.admin("GET", "/v1/admin/repositories", async () => ({
      repositories: await c.listRepositories(),
    }));
    this.admin("PUT", "/v1/admin/repositories/:owner/:repo", async (req, p) =>
      c.putRepository(
        parseBody(RepositoryName, JSON.stringify(`${p.owner}/${p.repo}`)),
        parseBody(RepositorySettings, req.body),
      ),
    );
    // How local-model runs have done in a repository, and trusting them again.
    this.admin(
      "GET",
      "/v1/admin/repositories/:owner/:repo/local-runs",
      async (_req, p) => {
        const repository = `${p.owner}/${p.repo}`;
        const record = await c.getLocalRuns(repository);
        return {
          repository,
          recent: record?.recent ?? [],
          stopped: Boolean(record?.stoppedAt),
          ...(record?.stoppedAt ? { stoppedAt: record.stoppedAt } : {}),
        };
      },
    );
    this.admin(
      "DELETE",
      "/v1/admin/repositories/:owner/:repo/local-runs",
      async (_req, p) => {
        await c.resetLocalRuns(`${p.owner}/${p.repo}`);
        return { reset: `${p.owner}/${p.repo}` };
      },
    );
    this.admin(
      "DELETE",
      "/v1/admin/repositories/:owner/:repo",
      async (_req, p) => {
        await c.removeRepository(`${p.owner}/${p.repo}`);
        return { removed: `${p.owner}/${p.repo}` };
      },
    );
    // An organization's roles: built-ins and the ones it set over them,
    // and its models. Set here, with the CLI or a Slack proposal.
    const roleName = (p: Record<string, string>) =>
      parseBody(RoleName, JSON.stringify(p.name));
    this.admin("GET", "/v1/admin/orgs/:owner/roles", async (_req, p) => {
      const found = await c.orgRoles(p.owner);
      return {
        owner: p.owner,
        roles: found.roles.map(({ instructions, ...role }) => ({
          ...role,
          instructions: instructions.length,
        })),
        models: found.config.models,
        settings: found.config.settings,
        errors: found.errors,
        ...(found.unreadable ? { unreadable: found.unreadable } : {}),
      };
    });
    this.admin("GET", "/v1/admin/orgs/:owner/roles/:name", async (_req, p) => {
      const role = await c.roleFor(p.owner, p.name);
      if (!role) {
        throw new CoordinatorError(
          "not_found",
          `${p.owner} has no role ${p.name}`,
        );
      }
      const own = await c.getOrgRole(p.owner, p.name);
      return {
        ...role,
        ...(own
          ? {
              text: own.text,
              updatedAt: own.updatedAt,
              updatedBy: own.updatedBy,
            }
          : {}),
      };
    });
    this.admin("PUT", "/v1/admin/orgs/:owner/roles/:name", async (req, p) => {
      const { text } = parseBody(SetRoleRequest, req.body);
      const record = await c.putOrgRole(p.owner, roleName(p), text, "admin");
      return record.role;
    });
    this.admin(
      "DELETE",
      "/v1/admin/orgs/:owner/roles/:name",
      async (_req, p) => {
        if (!(await c.removeOrgRole(p.owner, roleName(p)))) {
          throw new CoordinatorError(
            "not_found",
            `${p.owner} hasn't set a role ${p.name}`,
          );
        }
        return { removed: p.name };
      },
    );
    this.admin("GET", "/v1/admin/orgs/:owner/models", async (_req, p) => {
      const [own, found] = await Promise.all([
        c.getOrgModels(p.owner),
        c.orgRoles(p.owner),
      ]);
      return {
        owner: p.owner,
        // What Kado uses: the organization's, the built-ins filling in.
        models: found.config.models,
        settings: found.config.settings,
        ...(own
          ? {
              text: own.text,
              updatedAt: own.updatedAt,
              updatedBy: own.updatedBy,
            }
          : { builtIn: true }),
      };
    });
    this.admin("PUT", "/v1/admin/orgs/:owner/models", async (req, p) => {
      const { text } = parseBody(SetOrgModelsRequest, req.body);
      const record = await c.putOrgModels(p.owner, text, "admin");
      return record
        ? { owner: p.owner, config: record.config }
        : { owner: p.owner, builtIn: true };
    });
    // The organization's workflow registry and the people behind its roles.
    this.admin("GET", "/v1/admin/orgs/:owner/workflows", async (_req, p) => {
      const own = await c.getOrgWorkflows(p.owner);
      const def = softwareDelivery({
        columns: { testing: "Testing" },
      }).definition;
      const defaultConfig = {
        workflows: [{ ...def, current: "1", holders: { reviewer: [] } }],
      };
      return own
        ? {
            owner: p.owner,
            config: own.config,
            text: own.text,
            updatedAt: own.updatedAt,
            updatedBy: own.updatedBy,
            defaultConfig,
          }
        : { owner: p.owner, builtIn: true, defaultConfig };
    });
    this.admin("PUT", "/v1/admin/orgs/:owner/workflows", async (req, p) => {
      const { text } = parseBody(SetOrgWorkflowsRequest, req.body);
      const record = await c.putOrgWorkflows(p.owner, text, "admin");
      return record
        ? { owner: p.owner, config: record.config }
        : { owner: p.owner, builtIn: true };
    });
    this.admin("GET", "/v1/admin/orgs/:owner/settings", async (_req, p) =>
      c.getOrgSettings(p.owner),
    );
    this.admin("PUT", "/v1/admin/orgs/:owner/settings", async (req, p) => {
      const settings = parseBody(OrgSettings, req.body);
      // Choosing ContextNest without a nest to read would fail every run's
      // memory read, so it needs one connected first.
      // Only when the provider is being switched on, not when it's echoed back.
      if (
        settings.memoryProvider === "contextnest" &&
        (await c.getOrgSettings(p.owner)).memoryProvider !== "contextnest" &&
        !options.builtInMemory?.includes("contextnest") &&
        !(await options.contextnest?.connected(p.owner))
      ) {
        throw new CoordinatorError(
          "bad_request",
          options.contextnest
            ? "connect a ContextNest nest first: kado org connect <org> contextnest <label> --url <nest mcp url> --key-stdin"
            : "ContextNest isn't available in this installation",
        );
      }
      return c.putOrgSettings(p.owner, settings);
    });
    // Models side by side: outcomes and cost per model, for comparing them.
    this.admin("GET", "/v1/admin/orgs/:owner/model-report", async (_req, p) =>
      c.modelReport(p.owner),
    );
    // Monthly spend against each organization's cap, and setting the cap.
    this.admin("GET", "/v1/admin/spend", async () => ({
      spend: await c.listSpend(),
    }));
    this.admin("GET", "/v1/admin/orgs/:owner/spend", async (_req, p) =>
      c.orgSpend(p.owner),
    );
    this.admin("PUT", "/v1/admin/orgs/:owner/cap", async (req, p) =>
      c.setMonthlyCap(
        p.owner,
        parseBody(z.object({ usd: z.number().min(0).max(1_000_000) }), req.body)
          .usd,
      ),
    );
    // Kado orgs: one Slack workspace, many GitHub organizations, and the
    // settings, cap and spend they share.
    this.admin("GET", "/v1/admin/kado-orgs", async () => {
      const orgs = [];
      for (const org of await c.kadoOrgs.list()) {
        orgs.push(await c.kadoOrgView(org.id));
      }
      return { orgs };
    });
    this.admin("POST", "/v1/admin/kado-orgs", async (req) =>
      c.kadoOrgs.create(parseBody(CreateKadoOrgRequest, req.body)),
    );
    this.admin("POST", "/v1/admin/kado-orgs/migrate", async (req) =>
      c.migrateKadoOrgs(
        parseBody(z.object({ apply: z.boolean().optional() }), req.body)
          .apply === true,
      ),
    );
    this.admin("GET", "/v1/admin/kado-orgs/:id", async (_req, p) =>
      c.kadoOrgView(p.id),
    );
    this.admin("PUT", "/v1/admin/kado-orgs/:id/connections", async (req, p) => {
      const request = parseBody(ConnectRequest, req.body);
      if (request.provider !== "contextnest") {
        return c.connectKadoOrg(p.id, request, "admin");
      }
      if (!options.contextnest) {
        throw new CoordinatorError(
          "bad_request",
          "this installation has no ContextNest secret store; deploy the latest version first",
        );
      }
      // Tested right away: open the nest. A nest that
      // doesn't answer is kept as a `failed` connection with the reason, so
      // `kado org show` says why.
      const connection = await c.connectKadoOrg(p.id, request, "admin");
      const failure = await options.contextnest.verify({
        kadoOrg: await c.kadoOrgId(p.id),
        connection,
      });
      return {
        ...connection,
        status: failure ? "failed" : "active",
        ...(failure ? { lastError: failure.message } : {}),
      };
    });
    this.admin(
      "DELETE",
      "/v1/admin/kado-orgs/:id/connections/:provider/:account",
      async (_req, p) => {
        const provider = ConnectionProvider.safeParse(p.provider);
        if (!provider.success) {
          throw new CoordinatorError(
            "bad_request",
            `${p.provider} isn't a provider: github, slack, figma or contextnest`,
          );
        }
        await c.disconnectKadoOrg(p.id, provider.data, p.account);
        // With no nest left, an org still on ContextNest would fail every
        // memory read, so it goes back to Kado's own notes.
        if (provider.data === "contextnest") {
          const id = await c.kadoOrgId(p.id);
          const left = (await c.kadoOrgs.connections(id)).some(
            (n) =>
              n.provider === "contextnest" &&
              n.status !== "revoked" &&
              n.capabilities.includes("memory"),
          );
          const settings = await c.getOrgSettings(id);
          if (
            !left &&
            !options.builtInMemory?.includes("contextnest") &&
            settings.memoryProvider === "contextnest"
          ) {
            await c.putOrgSettings(id, {
              ...settings,
              memoryProvider: "dynamodb",
            });
          }
        }
        return { disconnected: true };
      },
    );
    this.admin("PUT", "/v1/admin/kado-orgs/:id/figma-write", async (req, p) =>
      c.setFigmaWrite(
        p.id,
        parseBody(
          z.object({ scope: FigmaWriteScope.nullable() }).strict(),
          req.body,
        ).scope,
        "admin",
      ),
    );
    this.admin("PUT", "/v1/admin/kado-orgs/:id/admins", async (req, p) =>
      c.setKadoOrgAdmins(
        p.id,
        parseBody(
          z
            .object({
              add: z.array(Login).optional(),
              remove: z.array(Login).optional(),
            })
            .strict(),
          req.body,
        ),
      ),
    );
    this.admin("PUT", "/v1/admin/kado-orgs/:id/egress", async (req, p) =>
      c.setKadoOrgEgress(
        p.id,
        parseBody(
          z
            .object({
              add: z.array(z.string().min(1).max(253)).max(50).optional(),
              remove: z.array(z.string().min(1).max(253)).max(50).optional(),
            })
            .strict(),
          req.body,
        ),
      ),
    );
    this.admin("GET", "/v1/admin/boards", async () => ({
      boards: await c.listBoards(),
    }));
    this.admin("PUT", "/v1/admin/boards/:owner/:number", async (req, p) => {
      if (!options.boards) {
        throw new CoordinatorError(
          "bad_request",
          "GitHub is not connected; run kado connect github",
        );
      }
      return options.boards.set(
        parseBody(BoardName, JSON.stringify(`${p.owner}/${p.number}`)),
        parseBody(BoardSettings, req.body),
      );
    });
    this.admin("DELETE", "/v1/admin/boards/:owner/:number", async (_req, p) => {
      await c.removeBoard(`${p.owner}/${p.number}`);
      return { removed: `${p.owner}/${p.number}` };
    });

    this.admin("GET", "/v1/admin/models", async () => ({
      catalog: (await c.getModelCatalog()) ?? null,
    }));
    this.admin("PUT", "/v1/admin/models", async (req) =>
      c.putModelCatalog(parseBody(ModelCatalog, req.body)),
    );
    this.admin("PUT", "/v1/admin/slack/admin", async (req) => {
      const body = parseBody(
        z.object({ team: SlackTeamId, channel: SlackChannelId }),
        req.body,
      );
      return c.putSlackAdmin(body.team, body.channel);
    });
    this.admin("GET", "/v1/admin/slack/workspaces", async () => ({
      workspaces: await c.listSlackWorkspaces(),
    }));
    this.admin("PUT", "/v1/admin/slack/workspaces/:team", async (req, p) =>
      c.putSlackWorkspace(
        parseBody(SlackTeamId, JSON.stringify(p.team)),
        parseBody(SlackWorkspaceSettings, req.body),
      ),
    );
    this.admin(
      "DELETE",
      "/v1/admin/slack/workspaces/:team",
      async (_req, p) => {
        await c.removeSlackWorkspace(p.team);
        return { removed: p.team };
      },
    );
    this.admin(
      "PUT",
      "/v1/admin/slack/workspaces/:team/channels/:channel",
      async (req, p) =>
        c.putSlackChannel(
          p.team,
          parseBody(SlackChannelId, JSON.stringify(p.channel)),
          parseBody(SlackChannelSettings, req.body),
        ),
    );
    this.admin(
      "DELETE",
      "/v1/admin/slack/workspaces/:team/channels/:channel",
      async (_req, p) => {
        await c.removeSlackChannel(p.team, p.channel);
        return { removed: p.channel };
      },
    );

    this.notes();
    this.secretRoutes();
    this.accessRoutes();

    this.add("POST", "/v1/ingress/:source", async (req, p) => {
      if (!options.integrations || !options.ingressQueue) {
        throw new CoordinatorError("not_found", `no integration ${p.source}`);
      }
      const integration = options.integrations.get(p.source);
      // Verify and durably queue before acknowledging; the work happens later.
      const verified = await integration.verify({
        headers: req.headers,
        body: req.body ?? "",
      });
      if (isReply(verified)) return verified.reply;
      await options.ingressQueue.send(verified);
      return {
        status: integration.acknowledge ?? 202,
        body: { accepted: verified.deliveryId },
      };
    });

    this.add("GET", "/v1/oauth/:source", async (req, p) => {
      // A CLI sign-in comes back on the App's one callback too; its state
      // says so.
      if (options.access?.owns(req.query?.state)) {
        return options.access.complete(req.query ?? {});
      }
      const integration = options.integrations?.find(p.source);
      if (!integration?.oauth) {
        throw new CoordinatorError("not_found", `no install for ${p.source}`);
      }
      return integration.oauth(req.query ?? {});
    });
  }

  /**
   * Organization notes: operators read and correct them; an agent reads its
   * own organization's with the token its lease came with.
   */
  private notes() {
    const memory = () => {
      if (!this.options.memory) {
        throw new CoordinatorError("not_found", "notes are not set up");
      }
      return this.options.memory;
    };
    const owner = (p: Record<string, string>) =>
      parseBody(Login, JSON.stringify(p.owner));
    const repo = (value: string | undefined) =>
      value ? parseBody(RepoName, JSON.stringify(value)) : undefined;

    // An agent answering a conversation turn uses Kado's tools with its
    // run's token, which dies with the lease.
    this.add("GET", "/v1/assistant/tools", async (req) => {
      const token = bearer(req.headers);
      if (!token) throw new CoordinatorError("unauthorized", "missing token");
      await this.options.coordinator.authenticateNotesToken(token);
      if (!this.options.assistantTools) {
        throw new CoordinatorError("not_found", "the assistant isn't set up");
      }
      return {
        status: 200,
        body: { tools: this.options.assistantTools.describe() },
      };
    });
    this.add("POST", "/v1/assistant/tools/:tool", async (req, p) => {
      const token = bearer(req.headers);
      if (!token) throw new CoordinatorError("unauthorized", "missing token");
      const assignment =
        await this.options.coordinator.authenticateNotesToken(token);
      if (!this.options.assistantTools) {
        throw new CoordinatorError("not_found", "the assistant isn't set up");
      }
      const input = parseBody(z.record(z.string(), z.unknown()), req.body);
      return {
        status: 200,
        body: {
          result: await this.options.assistantTools.run(
            p.tool,
            input,
            assignment,
          ),
        },
      };
    });

    // An agent's `gh`: a read-only token for the repositories of its run
    // (the task's and the rest of its workspace, which includes the
    // repository's related ones), while the lease lasts. Any other
    // repository or organization is refused here, whatever the wrapper
    // on the worker asked for.
    this.add("GET", "/v1/github/token", async (req) => {
      const token = bearer(req.headers);
      if (!token) throw new CoordinatorError("unauthorized", "missing token");
      const assignment =
        await this.options.coordinator.authenticateNotesToken(token);
      const allowed = runRepositories(assignment);
      const refuse = (what: string) =>
        new CoordinatorError(
          "forbidden",
          `this run reads ${allowed.join(", ")} on GitHub, not ${what}`,
        );
      const named = req.query?.repo
        ? parseBody(FullRepoName, JSON.stringify(req.query.repo))
        : undefined;
      if (named && !allowed.some((r) => same(r, named))) throw refuse(named);
      const asked = named
        ? named.split("/")[0]
        : req.query?.owner
          ? parseBody(Login, JSON.stringify(req.query.owner))
          : assignment.repository.split("/")[0];
      const names = allowed
        .filter((r) => same(r.split("/")[0], asked))
        .map((r) => r.split("/")[1]);
      if (!names.length) throw refuse(asked);
      const read = await this.options.checkout?.readToken?.(asked, names);
      if (!read) {
        throw new CoordinatorError(
          "not_found",
          `Kado can't read ${asked} on GitHub`,
        );
      }
      return {
        status: 200,
        body: {
          owner: asked,
          repositories: names.map((n) => `${asked}/${n}`),
          ...read,
        },
      };
    });

    this.add("GET", "/v1/notes", async (req) => {
      const token = bearer(req.headers);
      if (!token) throw new CoordinatorError("unauthorized", "missing token");
      const assignment =
        await this.options.coordinator.authenticateNotesToken(token);
      const [org, name] = assignment.repository.split("/");
      return {
        status: 200,
        body: {
          owner: org,
          notes: await memory().lookup(
            org,
            {
              repository: repo(req.query?.repo) ?? name,
              subject: req.query?.subject || undefined,
            },
            this.options.members,
          ),
        },
      };
    });

    this.admin("GET", "/v1/admin/orgs/:owner/notes", async (req, p) => {
      const repository = repo(req.query?.repo);
      if (req.query?.digest && repository) {
        return {
          instructions: await memory().render(
            owner(p),
            repository,
            this.options.members,
          ),
        };
      }
      const notes = await memory().list(owner(p));
      return {
        notes: repository
          ? notes.filter(
              (n) =>
                !n.repository ||
                n.repository.toLowerCase() === repository.toLowerCase(),
            )
          : notes,
      };
    });
    this.admin("POST", "/v1/admin/orgs/:owner/notes", async (req, p) =>
      memory().add(owner(p), parseBody(AddNoteRequest, req.body)),
    );
    this.admin("DELETE", "/v1/admin/orgs/:owner/notes/:id", async (_req, p) => {
      await memory().remove(owner(p), p.id);
      return { removed: p.id };
    });
    this.admin(
      "POST",
      "/v1/admin/orgs/:owner/notes/:id/accept",
      async (_req, p) => memory().accept(owner(p), p.id),
    );
    this.admin(
      "POST",
      "/v1/admin/orgs/:owner/notes/:id/reject",
      async (_req, p) => {
        await memory().reject(owner(p), p.id);
        return { rejected: p.id };
      },
    );
    this.admin(
      "POST",
      "/v1/admin/orgs/:owner/forget/:login",
      async (_req, p) => ({
        forgotten: parseBody(Login, JSON.stringify(p.login)),
        removed: await memory().forget(owner(p), p.login),
      }),
    );
    this.admin(
      "POST",
      "/v1/admin/orgs/:owner/digests/:repo/revert",
      async (_req, p) => ({
        digest: (await memory().revertDigest(owner(p), repo(p.repo)!)) ?? null,
      }),
    );
  }

  /**
   * Logins QA runs may use: operators set, list and delete them. Listing
   * shows names, fields and dates, never values.
   */
  private secretRoutes() {
    const store = () => {
      if (!this.options.secrets) {
        throw new CoordinatorError("not_found", "secrets are not set up");
      }
      return this.options.secrets;
    };
    const owner = (p: Record<string, string>) =>
      parseBody(Login, JSON.stringify(p.owner));
    this.admin("GET", "/v1/admin/orgs/:owner/secrets", async (_req, p) => ({
      secrets: await store().list(owner(p)),
    }));
    this.admin("PUT", "/v1/admin/orgs/:owner/secrets/:name", async (req, p) => {
      const body = parseBody(SetSecretRequest, req.body);
      return store().set(owner(p), secretName(p.name), {
        ...(body.description ? { description: body.description } : {}),
        fields: body.fields,
        createdBy: "operator",
      });
    });
    this.admin(
      "DELETE",
      "/v1/admin/orgs/:owner/secrets/:name",
      async (_req, p) => {
        const name = secretName(p.name);
        if (!(await store().remove(owner(p), name))) {
          throw new CoordinatorError("not_found", `no secret ${name}`);
        }
        return { removed: name };
      },
    );
  }

  /**
   * People at the command line: GitHub sign-in (a device-style flow that
   * works over SSH), and putting computers in pools without hand-passed
   * codes. Operators can see and decide join requests too.
   */
  private accessRoutes() {
    const access = () => {
      if (!this.options.access) {
        throw new CoordinatorError(
          "not_found",
          "signing in from the CLI is not set up on this installation",
        );
      }
      return this.options.access;
    };
    const chat = () => {
      if (!this.options.chat) {
        throw new CoordinatorError(
          "not_found",
          "kado chat is not set up on this installation",
        );
      }
      return this.options.chat;
    };
    this.add("POST", "/v1/auth/device", async (req) => {
      const { machineName } = parseBody(DeviceStartRequest, req.body);
      return {
        status: 200,
        body: await access().startDevice(publicUrl(req), machineName),
      };
    });
    this.add("GET", "/v1/auth/device", async (req) =>
      access().devicePage(req.query ?? {}),
    );
    this.add("POST", "/v1/auth/device/token", async (req) => ({
      status: 200,
      body: await access().pollDevice(
        parseBody(DeviceTokenRequest, req.body).deviceCode,
      ),
    }));
    this.person("GET", "/v1/me", async (session) => ({
      login: session.login,
    }));
    this.person("DELETE", "/v1/me/session", async (session) => {
      await access().signOut(session);
      return { signedOut: true };
    });
    this.person("GET", "/v1/me/orgs", async (session) => ({
      orgs: await chat().orgsOf(session.login),
    }));
    this.person("POST", "/v1/me/chat", async (session, req) =>
      chat().chat(session.login, parseBody(ChatBody, req.body)),
    );
    this.person("GET", "/v1/me/pools", async (session) => ({
      pools: await access().pools(session.login),
    }));
    this.person("POST", "/v1/me/workers", async (session, req) =>
      access().join(session.login, parseBody(JoinRequestBody, req.body)),
    );
    this.person("GET", "/v1/me/join-requests/:id", async (session, _req, p) =>
      access().requestStatus(session.login, p.id),
    );
    this.person("GET", "/v1/me/join-requests", async (session) => ({
      requests: await access().pending(session.login),
    }));
    this.person(
      "POST",
      "/v1/me/join-requests/:id/:decision",
      async (session, req, p) =>
        access().decide(
          p.id,
          decision(p.decision),
          session.login,
          parseBody(ApproveJoinBody, req.body),
        ),
    );
    this.admin("GET", "/v1/admin/join-requests", async () => ({
      requests: await access().pending(),
    }));
    this.admin(
      "POST",
      "/v1/admin/join-requests/:id/:decision",
      async (req, p) =>
        access().decide(
          p.id,
          decision(p.decision),
          undefined,
          parseBody(ApproveJoinBody, req.body),
        ),
    );
  }

  public async handle(raw: HttpRequest): Promise<HttpResponse> {
    const request = { ...raw, headers: lowerHeaders(raw.headers) };
    try {
      for (const route of this.routes) {
        if (route.method !== request.method) continue;
        const match = route.pattern.exec(request.path);
        if (!match) continue;
        const params = Object.fromEntries(
          route.names.map((name, i) => [
            name,
            decodeURIComponent(match[i + 1]),
          ]),
        );
        return await route.handler(request, params);
      }
      throw new CoordinatorError("not_found", "no such route");
    } catch (error) {
      if (error instanceof CoordinatorError) {
        return {
          status: error.status,
          body: {
            error: error.code,
            message: error.message,
            state: error.state,
          },
        };
      }
      console.error(
        JSON.stringify({
          msg: "kado.unhandled",
          path: request.path,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return {
        status: 500,
        body: { error: "internal", message: "internal error" },
      };
    }
  }

  private add(method: string, path: string, handler: Handler) {
    const names: Array<string> = [];
    const pattern = new RegExp(
      `^${path.replace(/:([a-z]+)/g, (_m, name: string) => {
        names.push(name);
        return "([^/]+)";
      })}$`,
    );
    this.routes.push({ method, pattern, names, handler });
  }

  private worker(
    method: string,
    path: string,
    handler: (
      worker: WorkerRecord,
      request: HttpRequest,
      params: Record<string, string>,
    ) => Promise<unknown>,
  ) {
    this.add(method, path, async (request, params) => {
      this.checkProtocol(request);
      const token = bearer(request.headers);
      if (!token) throw new CoordinatorError("unauthorized", "missing token");
      const worker = await this.options.coordinator.authenticateWorker(token);
      const c = this.options.coordinator;
      // A body too big for the API was put in storage first.
      const upload = uploadedRef(request.body);
      const body =
        upload && params.id
          ? { ...request, body: await c.readUpload(params.id, upload) }
          : request;
      const result = await handler(worker, body, params);
      return {
        status: 200,
        body: params.id ? await c.stageDownload(params.id, result) : result,
      };
    });
  }

  /** A route for someone signed in from the CLI. */
  private person(
    method: string,
    path: string,
    handler: (
      session: Session,
      request: HttpRequest,
      params: Record<string, string>,
    ) => Promise<unknown>,
  ) {
    this.add(method, path, async (request, params) => {
      const token = bearer(request.headers);
      if (!token) throw new CoordinatorError("unauthorized", "sign in first");
      if (!this.options.access) {
        throw new CoordinatorError(
          "not_found",
          "signing in from the CLI is not set up on this installation",
        );
      }
      const session = await this.options.access.authenticate(token);
      return { status: 200, body: await handler(session, request, params) };
    });
  }

  private admin(
    method: string,
    path: string,
    handler: (
      request: HttpRequest,
      params: Record<string, string>,
    ) => Promise<unknown>,
  ) {
    this.add(method, path, async (request, params) => {
      const token = bearer(request.headers);
      const expected = await this.options.adminToken();
      if (!token || !expected || !safeEqual(token, expected)) {
        throw new CoordinatorError("unauthorized", "operator token required");
      }
      return { status: 200, body: await handler(request, params) };
    });
  }

  private checkProtocol(request: HttpRequest) {
    const header = request.headers[HEADERS.protocolVersion];
    const result = checkCompatibility(
      header === undefined ? undefined : Number(header),
    );
    if (!result.compatible) {
      throw new CoordinatorError("upgrade_required", result.message);
    }
  }
}
