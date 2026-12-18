import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";

/** A `signState` token's payload: text fields and when it expires. */
const StatePayload = z.object({ exp: z.number() }).catchall(z.string());

export const newId = (prefix: string): string =>
  `${prefix}_${randomBytes(10).toString("hex")}`;

export const newSecret = (): string => randomBytes(32).toString("base64url");

export const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Worker tokens carry the worker id so the coordinator can look the worker up
 * and compare a hash; the secret itself is never stored.
 */
export const WORKER_TOKEN_PREFIX = "kwt_";

export const formatWorkerToken = (workerId: string, secret: string): string =>
  `${WORKER_TOKEN_PREFIX}${workerId}.${secret}`;

export const parseWorkerToken = (
  token: string,
): { workerId: string; secret: string } | undefined => {
  if (!token.startsWith(WORKER_TOKEN_PREFIX)) return undefined;
  const body = token.slice(WORKER_TOKEN_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0 || dot === body.length - 1) return undefined;
  return { workerId: body.slice(0, dot), secret: body.slice(dot + 1) };
};

/**
 * A notes lookup token names its assignment and attempt; only the secret's
 * hash is kept, on the attempt.
 */
export const NOTES_TOKEN_PREFIX = "kno_";

export const formatNotesToken = (
  assignmentId: string,
  attemptId: string,
  secret: string,
): string => `${NOTES_TOKEN_PREFIX}${assignmentId}.${attemptId}.${secret}`;

export const parseNotesToken = (
  token: string,
): { assignmentId: string; attemptId: string; secret: string } | undefined => {
  if (!token.startsWith(NOTES_TOKEN_PREFIX)) return undefined;
  const [assignmentId, attemptId, ...rest] = token
    .slice(NOTES_TOKEN_PREFIX.length)
    .split(".");
  const secret = rest.join(".");
  if (!assignmentId || !attemptId || !secret) return undefined;
  return { assignmentId, attemptId, secret };
};

/**
 * A short-lived token to carry through an outside sign-in (OAuth `state`),
 * signed so the callback can trust what it says without storing it.
 */
export const signState = (
  key: string,
  payload: Record<string, string>,
  expiresAt: number,
): string => {
  const body = Buffer.from(
    JSON.stringify({ ...payload, exp: expiresAt }),
  ).toString("base64url");
  const mac = createHmac("sha256", key).update(body).digest("base64url");
  return `${body}.${mac}`;
};

/** The payload of a token from `signState`, if it's genuine and current. */
export const readState = (
  key: string,
  token: string | undefined,
  now: number,
): Record<string, string> | undefined => {
  if (!token) return undefined;
  const [body, mac] = token.split(".");
  if (!body || !mac) return undefined;
  const expected = createHmac("sha256", key).update(body).digest("base64url");
  if (!safeEqual(mac, expected)) return undefined;
  try {
    const parsed = StatePayload.parse(
      JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
    );
    if (parsed.exp < now) return undefined;
    const { exp: _exp, ...rest } = parsed;
    return rest;
  } catch {
    return undefined;
  }
};
