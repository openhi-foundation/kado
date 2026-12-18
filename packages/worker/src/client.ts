import {
  HEADERS,
  PROTOCOL_VERSION,
  AnsweredResponse,
  type AssignmentState,
  AssignmentStateSchema,
  type ClaimRequest,
  ClaimResponse,
  AssignmentSkills,
  EgressResponse,
  type EnrollRequest,
  EnrollResponse,
  type EventsRequest,
  EventsResponse,
  HealthResponse,
  HeartbeatResponse,
  type LeaseRef,
  ProtocolError,
  type ReconcileRequest,
  ReconcileResponse,
  type ResultRequest,
  ResultResponse,
  MAX_DIRECT_BYTES,
  AttachmentDownload,
  UploadSlot,
  PartialDownload,
  SecretsDownload,
  SessionDownload,
  SessionSaved,
  type SessionUpload,
  StagedDownload,
  type WaitRequest,
  WaitResponse,
  WhoamiResponse,
  GuardReview,
  type GuardReviewRequest,
} from "@kado/protocol";
import { z } from "zod";
import { WORKER_VERSION } from "./config";

/**
 * A coordinator's error body. Every field may be missing (a proxy's error
 * page, say), and a state this worker doesn't know is left out rather than
 * losing the error's code.
 */
const ErrorBody = ProtocolError.partial().extend({
  state: AssignmentStateSchema.optional().catch(undefined),
});

/** A response as sent, or where the coordinator left one too big to send. */
const Reply = <S extends z.ZodType>(schema: S) =>
  z.union([
    StagedDownload.transform((staged) => ({ staged: staged.$download })),
    schema.transform((data: z.output<S>) => ({ data })),
  ]);

export class ApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly state?: AssignmentState,
  ) {
    super(message);
  }

  public get staleOwner(): boolean {
    return this.code === "stale_owner";
  }

  /** Worth retrying with backoff: the coordinator or network was unavailable. */
  public get transient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/**
 * Outbound HTTPS calls to the installation. The worker never listens on a
 * port; it polls.
 */
export class CoordinatorClient {
  public static async enroll(
    baseUrl: string,
    request: EnrollRequest,
  ): Promise<EnrollResponse> {
    return new CoordinatorClient(baseUrl).call(
      EnrollResponse,
      "/v1/enroll",
      request,
    );
  }

  public constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  public health(): Promise<HealthResponse> {
    return this.call(HealthResponse, "/v1/health");
  }

  public whoami(): Promise<WhoamiResponse> {
    return this.call(WhoamiResponse, "/v1/whoami");
  }

  /**
   * The egress allowlist for this worker's own proxy (a laptop's sidecar):
   * the base list and its Kado orgs' extra hosts. `owners` are the
   * repositories' owners, for a worker in no pool.
   */
  public egress(owners: ReadonlyArray<string> = []): Promise<EgressResponse> {
    const query = owners.length
      ? `?owners=${encodeURIComponent(owners.join(","))}`
      : "";
    return this.call(EgressResponse, `/v1/egress${query}`);
  }

  public claim(request: ClaimRequest): Promise<ClaimResponse> {
    return this.call(ClaimResponse, "/v1/claim", request);
  }

  public start(
    id: string,
    lease: LeaseRef,
    steering?: boolean,
  ): Promise<HeartbeatResponse> {
    return this.call(HeartbeatResponse, `/v1/assignments/${id}/start`, {
      ...lease,
      ...(steering ? { steering } : {}),
    });
  }

  public heartbeat(id: string, lease: LeaseRef): Promise<HeartbeatResponse> {
    return this.call(
      HeartbeatResponse,
      `/v1/assignments/${id}/heartbeat`,
      lease,
    );
  }

  public events(id: string, request: EventsRequest): Promise<EventsResponse> {
    return this.call(EventsResponse, `/v1/assignments/${id}/events`, request);
  }

  public result(id: string, request: ResultRequest): Promise<ResultResponse> {
    return this.call(ResultResponse, `/v1/assignments/${id}/result`, request);
  }

  public wait(id: string, request: WaitRequest): Promise<WaitResponse> {
    return this.call(WaitResponse, `/v1/assignments/${id}/wait`, request);
  }

  public answered(id: string, lease: LeaseRef): Promise<AnsweredResponse> {
    return this.call(AnsweredResponse, `/v1/assignments/${id}/answered`, lease);
  }

  public saveSession(id: string, upload: SessionUpload): Promise<SessionSaved> {
    return this.call(SessionSaved, `/v1/assignments/${id}/session`, upload);
  }

  public session(id: string): Promise<SessionDownload> {
    return this.call(SessionDownload, `/v1/assignments/${id}/session`);
  }

  /** An earlier attempt's work in progress in one repository. */
  public partial(id: string, repository: string): Promise<PartialDownload> {
    return this.call(
      PartialDownload,
      `/v1/assignments/${id}/partial?repository=${encodeURIComponent(repository)}`,
    );
  }

  /** One of the assignment's images. */
  public attachment(id: string, index: number): Promise<AttachmentDownload> {
    return this.call(
      AttachmentDownload,
      `/v1/assignments/${id}/attachments/${index}`,
    );
  }

  /**
   * Ask the coordinator's reviewer about an agent's tool call that passed
   * the guard's rules but leaves the task.
   */
  public review(id: string, request: GuardReviewRequest): Promise<GuardReview> {
    return this.call(
      GuardReview,
      `/v1/assignments/${id}/guard/review`,
      request,
    );
  }

  /** The logins a QA run may use, while this machine holds its lease. */
  public secrets(id: string): Promise<SecretsDownload> {
    return this.call(SecretsDownload, `/v1/assignments/${id}/secrets`);
  }

  /** The org skill library to project into this run's harness folders. */
  public skills(id: string): Promise<AssignmentSkills> {
    return this.call(AssignmentSkills, `/v1/assignments/${id}/skills`);
  }

  /**
   * Put a file, such as a QA run's screenshot, in the assignment's upload
   * slot; its reference, or undefined when the coordinator has no slots.
   */
  public uploadFile(id: string, body: Uint8Array): Promise<string | undefined> {
    return this.upload(id, body);
  }

  public reconcile(
    id: string,
    request: ReconcileRequest,
  ): Promise<ReconcileResponse> {
    return this.call(
      ReconcileResponse,
      `/v1/assignments/${id}/reconcile`,
      request,
    );
  }

  /**
   * Put a request body in the assignment's upload slot; its reference, or
   * undefined when the coordinator takes everything inline (a local one).
   */
  private async upload(
    assignment: string,
    payload: string | Uint8Array,
  ): Promise<string | undefined> {
    let slot: UploadSlot;
    try {
      slot = await this.call(
        UploadSlot,
        `/v1/assignments/${assignment}/uploads`,
        {},
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return undefined;
      throw error;
    }
    const put = await fetch(slot.url, {
      method: "PUT",
      body: payload,
      signal: AbortSignal.timeout(300_000),
    });
    if (!put.ok) {
      throw new ApiError(put.status, "upload_failed", put.statusText);
    }
    return slot.ref;
  }

  /**
   * A request to the coordinator, its response checked against `schema`.
   * With a body it's a POST, without one a GET.
   */
  private async call<S extends z.ZodType>(
    schema: S,
    path: string,
    body?: unknown,
  ): Promise<z.output<S>> {
    const method = body === undefined ? "GET" : "POST";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      [HEADERS.protocolVersion]: String(PROTOCOL_VERSION),
      [HEADERS.workerVersion]: WORKER_VERSION,
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;

    let payload = body === undefined ? undefined : JSON.stringify(body);
    // Too big for the API: put it in storage and send where it is.
    const assignment = /^\/v1\/assignments\/([^/]+)\//.exec(path)?.[1];
    if (payload && payload.length > MAX_DIRECT_BYTES && assignment) {
      const ref = await this.upload(assignment, payload);
      if (ref) payload = JSON.stringify({ $upload: ref });
    }

    const send = () =>
      fetch(new URL(path, this.baseUrl), {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(
          payload && payload.length > 1_000_000 ? 120_000 : 30_000,
        ),
      });

    let response: Response;
    try {
      // One immediate retry covers a pooled connection the coordinator
      // closed. Every call is safe to repeat: results and events are
      // deduplicated, and a claim whose response was lost expires and
      // returns to the queue.
      response = await send().catch(() => send());
    } catch (error) {
      throw new ApiError(
        0,
        "unreachable",
        `coordinator unreachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const text = (await response.text()) || "{}";
    if (!response.ok) {
      const parsed = ErrorBody.safeParse(JSON.parse(text));
      const error = parsed.success ? parsed.data : {};
      throw new ApiError(
        response.status,
        error.error ?? "error",
        error.message ?? response.statusText,
        error.state,
      );
    }
    const reply = Reply(schema).parse(JSON.parse(text));
    if ("data" in reply) {
      return reply.data;
    }
    // Too big for the API: the coordinator left it in storage.
    const staged = await fetch(reply.staged, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!staged.ok) {
      throw new ApiError(staged.status, "download_failed", staged.statusText);
    }
    return schema.parse(await staged.json());
  }
}
