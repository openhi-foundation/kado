import { HEADERS, Login, checkCompatibility } from "@kado/protocol";
import type { HttpRequest } from "../router";
import { CoordinatorError } from "../errors";
import type { z } from "zod";

export const bearer = (headers: Record<string, string | undefined>) => {
  const value = headers[HEADERS.authorization];

  return value?.startsWith("Bearer ") ? value.slice(7) : undefined;
};

export function requireBearer(request: HttpRequest, message = "missing token") {
  const token = bearer(request.headers);

  if (!token) {
    throw new CoordinatorError("unauthorized", message);
  }

  return token;
}

export const parseBody = <T>(
  schema: z.ZodType<T>,
  body: string | undefined,
): T => {
  let parsed: z.ZodSafeParseResult<T>;

  try {
    parsed = schema.safeParse(JSON.parse(body || "{}"));
  } catch {
    throw new CoordinatorError("bad_request", "body is not valid JSON");
  }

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

/** Where people reach this installation, from the request that came in. */
export const publicUrl = (request: HttpRequest): string => {
  const host = request.headers.host ?? "localhost";
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

  const proto =
    request.headers["x-forwarded-proto"] ?? (local ? "http" : "https");

  return `${proto}://${host}`;
};

export const owner = (p: Record<string, string>) =>
  parseBody(Login, JSON.stringify(p.owner));

export function checkProtocol(request: HttpRequest) {
  const header = request.headers[HEADERS.protocolVersion];

  const result = checkCompatibility(
    header === undefined ? undefined : Number(header),
  );

  if (!result.compatible) {
    throw new CoordinatorError("upgrade_required", result.message);
  }
}
