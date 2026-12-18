import { installRoutes } from "./http-routes/install";
import type {
  IngressReply,
  IngressEnvelope,
  IntegrationRegistry,
} from "./ingress";
import type { StoredSkill, Skill, GuardReview } from "@kado/protocol";
import type { Coordinator, AssignmentRecord } from "./coordinator";
import type { CheckoutProvider } from "./checkout";
import type { GitHubBoards } from "./github/boards";
import type { AssistantToolHost } from "./assistant/host";
import type { ContextNest } from "./contextnest";
import type { HostLookup } from "./mcp-connector";
import type { OrgMemoryProvider } from "./memory-provider";
import type { MemberCheck } from "./memory";
import type { EngineCards } from "./engine-cards";
import type { SecretStore } from "./secrets";
import type { CliAccess } from "./access";
import type { CliChat } from "./cli-chat";
import type { McpServer } from "./mcp";
import type { InstallationInfo } from "./installation-info";
import type { GuardReviewRequest } from "@kado/protocol";
import { RouteRegistry } from "./http-routes/registry";
import { CoordinatorError } from "./errors";
import { writeError } from "./substrate/utils/log";
import { errorMessage } from "./substrate/utils/strings";

export interface HttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | undefined>;
  readonly body?: string;
  readonly query?: Record<string, string | undefined>;
}

export type HttpResponse = IngressReply["reply"];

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
  ) => Promise<HttpResponse["body"]>,
) => void;

/** An organization's skill library, as the routes use it. */
export interface SkillStore {
  listOrgSkills(owner: string): Promise<Array<StoredSkill>>;
  getOrgSkill(owner: string, name: string): Promise<StoredSkill | undefined>;
  putOrgSkill(
    owner: string,
    skill: Omit<Skill, "updatedAt">,
  ): Promise<StoredSkill>;
  removeOrgSkill(owner: string, name: string): Promise<boolean>;
  /** Who administers the org and which GitHub organizations it holds. */
  skillScope(owner: string): Promise<{
    admins: ReadonlyArray<string>;
    githubOrgs: ReadonlyArray<string>;
    /** Whether a Kado org claims it; if not, it's a GitHub organization alone. */
    seeded: boolean;
  }>;
}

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
  /** Resolves MCP and nest hosts when a URL is vetted; tests inject it. */
  readonly lookup?: HostLookup;
  /** What Kado knows about each organization. */
  readonly memory?: OrgMemoryProvider;
  /** Whether a login is still an organization member, once GitHub is connected. */
  readonly members?: MemberCheck;
  /** Cards an outside workflow engine hands to Kado. */
  readonly engine?: EngineCards;
  /** Logins QA runs may use, by organization. */
  readonly secrets?: SecretStore;
  /** People signing in from the CLI and putting computers in pools. */
  readonly access?: CliAccess;
  /** `kado chat`: the assistant, for a person signed in from a terminal. */
  readonly chat?: CliChat;
  /** Kado as an MCP server at /v1/mcp, for the same signed-in people. */
  readonly mcp?: McpServer;
  /** Browser origins allowed to call /v1/mcp: the API's own and any others configured. */
  readonly mcpOrigins?: ReadonlyArray<string>;
  /**
   * Memory providers this installation keeps itself, with no connection to
   * make (a hosted build's own). An org can pick one at once.
   */
  readonly builtInMemory?: ReadonlyArray<string>;
  /** What this installation says about itself at `/v1/auth/config`. */
  readonly installation?: InstallationInfo;
  /** Microsoft Teams: the Bot Framework webhook at /v1/teams/messages. */
  readonly teams?: { handle(request: HttpRequest): Promise<HttpResponse> };
  /** Where skills are kept; the coordinator when not given. */
  readonly skills?: SkillStore;
  /** Adds admin routes of an installation's own, such as a hosted build's. */
  readonly routes?: (admin: AdminRoutes) => void;
  /**
   * The guard's reviewer, for an agent's tool call the worker's rules
   * passed but that leaves the task. Absent, a person decides.
   */
  readonly guardReviewer?: (
    assignment: AssignmentRecord,
    request: GuardReviewRequest,
  ) => Promise<GuardReview>;
}

export { COORDINATOR_VERSION } from "./http-routes/installation";

export { publicUrl } from "./http-routes/request";

export { runRepositories } from "./http-routes/worker/github-token";

const lowerHeaders = (headers: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );

/**
 * The coordinator's HTTP surface, independent of Lambda so the same routes
 * serve a local installation.
 */
export class Router {
  private readonly routes: RouteRegistry;

  public constructor(options: RouterOptions) {
    this.routes = new RouteRegistry(options);
    options.routes?.(this.routes.admin);

    installRoutes(this.routes);
  }

  public async handle(raw: HttpRequest): Promise<HttpResponse> {
    const request = { ...raw, headers: lowerHeaders(raw.headers) };

    try {
      return await this.routes.dispatch(request);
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

      writeError({
        msg: "kado.unhandled",
        path: request.path,
        error: errorMessage(error),
      });

      return {
        status: 500,
        body: { error: "internal", message: "internal error" },
      };
    }
  }
}
