import type { HttpRequest, HttpResponse } from "../router";
import { tenantOf, type TeamsActivity } from "./activity";
import type { TeamsChat } from "./chat";
import type { TeamsTokenVerifier } from "./jwt";

/** The largest activity body accepted. */
const MAX_BODY_BYTES = 1_000_000;

/**
 * The Teams webhook: a request reaches `TeamsChat.handle` only when its
 * Bot Framework token verified for the tenant the activity names.
 */
export class TeamsWebhook {
  public constructor(
    private readonly verifier: Pick<TeamsTokenVerifier, "verify">,
    private readonly chat: Pick<TeamsChat, "handle">,
  ) {}

  public async handle(request: HttpRequest): Promise<HttpResponse> {
    const header = Object.entries(request.headers).find(
      ([k]) => k.toLowerCase() === "authorization",
    )?.[1];
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return { status: 401, body: { error: "unauthorized" } };
    if (Buffer.byteLength(request.body ?? "") > MAX_BODY_BYTES) {
      return { status: 413, body: { error: "body too large" } };
    }
    let activity: TeamsActivity;
    try {
      const parsed: unknown = JSON.parse(request.body ?? "");
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { type?: unknown }).type !== "string"
      ) {
        throw new Error("not an activity");
      }
      activity = parsed as TeamsActivity;
    } catch {
      return { status: 400, body: { error: "body is not a JSON activity" } };
    }
    try {
      await this.verifier.verify(
        token,
        tenantOf(activity),
        activity.serviceUrl,
      );
    } catch {
      return { status: 401, body: { error: "unauthorized" } };
    }
    // Acknowledge now: the Bot Framework retries after ~15s, and a chat turn
    // can run longer than that, which would answer the same message twice.
    void this.chat.handle(activity).catch((error: unknown) => {
      console.error(
        "teams chat failed",
        error instanceof Error ? error.message : String(error),
      );
    });
    return { status: 202, body: {} };
  }
}
