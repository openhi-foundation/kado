import type {
  HttpRequest,
  HttpResponse,
  RouterOptions,
  AdminRoutes,
} from "../router";
import { StagedUpload } from "@kado/protocol";
import { CoordinatorError } from "../errors";
import type { WorkerRecord } from "../coordinator";
import { requireBearer, bearer, checkProtocol } from "./request";
import type { Session } from "../access";
import { safeEqual } from "../ids";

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

/** The storage reference a body sent as `{ "$upload": ref }` points at. */
const uploadedRef = (body: string | undefined): string | undefined => {
  if (!body || body.length > 2_000 || !body.includes("$upload")) {
    return undefined;
  }

  return parseUpload(body);
};

export class RouteRegistry {
  private readonly routes: Array<Route> = [];

  constructor(readonly options: RouterOptions) {}

  dispatch(request: HttpRequest) {
    let match: RegExpExecArray | null = null;

    const route = this.routes.find((candidate) => {
      if (candidate.method !== request.method) {
        return false;
      }

      match = candidate.pattern.exec(request.path);

      return match !== null;
    });

    if (!route || !match) {
      throw new CoordinatorError("not_found", "no such route");
    }

    return route.handler(request, decodeParams(route, match));
  }

  add(method: string, path: string, handler: Handler) {
    const names: Array<string> = [];

    const pattern = new RegExp(
      `^${path.replaceAll(/:([a-z]+)/g, (_m, name: string) => {
        names.push(name);

        return "([^/]+)";
      })}$`,
    );

    this.routes.push({ method, pattern, names, handler });
  }

  worker(
    method: string,
    path: string,
    handler: (
      worker: WorkerRecord,
      request: HttpRequest,
      params: Record<string, string>,
    ) => Promise<HttpResponse["body"]>,
  ) {
    this.add(method, path, async (request, params) => {
      checkProtocol(request);
      const token = requireBearer(request);
      const worker = await this.options.coordinator.authenticateWorker(token);
      const c = this.options.coordinator;
      // A body too big for the API was put in storage first.
      const upload = uploadedRef(request.body);

      const body =
        upload && params.id
          ? { ...request, body: await c.readUpload(params.id, upload, worker) }
          : request;

      const result = await handler(worker, body, params);

      return {
        status: 200,
        body: params.id ? await c.stageDownload(params.id, result) : result,
      };
    });
  }

  /** A route for someone signed in from the CLI. */
  person(
    method: string,
    path: string,
    handler: (
      session: Session,
      request: HttpRequest,
      params: Record<string, string>,
    ) => Promise<HttpResponse["body"]>,
  ) {
    this.add(method, path, async (request, params) => {
      const session = await this.sessionOf(request);

      return { status: 200, body: await handler(session, request, params) };
    });
  }

  /** Who is signed in from the CLI, by the bearer token. */
  async sessionOf(request: HttpRequest): Promise<Session> {
    const token = requireBearer(request, "sign in first");

    return this.access().authenticate(token);
  }

  access() {
    if (!this.options.access) {
      throw new CoordinatorError(
        "not_found",
        "signing in from the CLI is not set up on this installation",
      );
    }

    return this.options.access;
  }

  readonly admin: AdminRoutes = (method, path, handler) => {
    this.add(method, path, async (request, params) => {
      await this.requireAdmin(request);

      return { status: 200, body: await handler(request, params) };
    });
  };

  async requireAdmin(request: HttpRequest) {
    const token = bearer(request.headers);
    const expected = await this.options.adminToken();

    if (!token || !expected || !safeEqual(token, expected)) {
      throw new CoordinatorError("unauthorized", "operator token required");
    }
  }
}

function decodeParams(route: Route, match: RegExpExecArray) {
  return Object.fromEntries(
    route.names.map((name, i) => {
      try {
        return [name, decodeURIComponent(match[i + 1])];
      } catch {
        throw new CoordinatorError(
          "bad_request",
          `${name} has a malformed % escape`,
        );
      }
    }),
  );
}

function parseUpload(body: string) {
  try {
    const parsed = StagedUpload.safeParse(JSON.parse(body));

    return parsed.success ? parsed.data.$upload : undefined;
  } catch {
    return undefined;
  }
}
