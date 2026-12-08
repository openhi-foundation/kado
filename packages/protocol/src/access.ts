import { z } from "zod";
import { Versions } from "./messages";
import { PoolId } from "./pools";
import { ModelSize } from "./roles";

/**
 * Signing in from the command line with GitHub, the way a TV signs in: the
 * CLI starts a sign-in, shows a short code and a link, and polls while the
 * person opens the link in any browser (so it works over SSH). Once GitHub
 * says who they are, the next poll returns a session token.
 */
export const DeviceStartRequest = z.object({
  /** Shown on the sign-in page, so people know which computer asked. */
  machineName: z.string().min(1).max(128).optional(),
});
export type DeviceStartRequest = z.infer<typeof DeviceStartRequest>;

export const DeviceStartResponse = z.object({
  /** Secret: only the CLI that started the sign-in holds it. */
  deviceCode: z.string(),
  /** What the person checks in the browser, like `BDWK-QTRM`. */
  userCode: z.string(),
  verificationUri: z.string(),
  verificationUriComplete: z.string(),
  expiresIn: z.number().int(),
  interval: z.number().int(),
});
export type DeviceStartResponse = z.infer<typeof DeviceStartResponse>;

export const DeviceTokenRequest = z.object({
  deviceCode: z.string().min(1).max(200),
});
export type DeviceTokenRequest = z.infer<typeof DeviceTokenRequest>;

export type DeviceTokenResponse =
  | { readonly status: "pending" }
  | {
      readonly status: "approved";
      readonly token: string;
      readonly login: string;
      readonly expiresAt: string;
    };

/** A pool a signed-in person may put a computer in. */
export interface PoolChoice {
  readonly pool: string;
  /** The organizations (or personal account) whose work the pool takes. */
  readonly owners: ReadonlyArray<string>;
  /** Whether this person is an admin of all of them, so joining needs no approval. */
  readonly admin: boolean;
}

/**
 * Asking to put this computer in a pool. An admin of the pool's
 * organizations is enrolled at once; anyone else's request waits for one.
 * No roles: the computer says the sizes of work it can run and whether it
 * serves a free local model, and the organizations' roles find it.
 */
export const JoinRequestBody = z.object({
  pool: PoolId,
  /** The model sizes of work this computer can run. */
  sizes: z.array(ModelSize).min(1),
  /** Whether it serves a local (free) model to run work on. */
  local: z.boolean(),
  /** That model, as its server lists it, so an approver sees it. */
  localModel: z.string().min(1).max(200).optional(),
  machineName: z.string().min(1).max(128),
  platform: z.string().min(1).max(64),
  versions: Versions,
});
export type JoinRequestBody = z.infer<typeof JoinRequestBody>;

/**
 * Approving a request, optionally narrowing it: the sizes of work the
 * computer takes and whether it may run work on its local model, in place
 * of what it asked for.
 */
export const ApproveJoinBody = z.object({
  sizes: z.array(ModelSize).min(1).optional(),
  local: z.boolean().optional(),
});
export type ApproveJoinBody = z.infer<typeof ApproveJoinBody>;

export const JOIN_STATUSES = [
  "pending",
  "approved",
  "denied",
  "enrolled",
] as const;
export type JoinStatus = (typeof JOIN_STATUSES)[number];

export interface JoinRequestView {
  readonly requestId: string;
  readonly login: string;
  readonly pool: string;
  readonly owners: ReadonlyArray<string>;
  readonly sizes: ReadonlyArray<ModelSize>;
  readonly local: boolean;
  readonly localModel?: string;
  readonly machineName: string;
  readonly platform: string;
  readonly status: JoinStatus;
  readonly createdAt: string;
  readonly decidedBy?: string;
  readonly decidedAt?: string;
  readonly workerId?: string;
}

/** What joining, or polling a request, comes back with. */
export type JoinResult =
  | {
      readonly status: "enrolled";
      readonly workerId: string;
      readonly token: string;
      readonly pool: string;
      readonly sizes: ReadonlyArray<ModelSize>;
      readonly local: boolean;
    }
  | { readonly status: "pending"; readonly requestId: string }
  | { readonly status: "denied"; readonly requestId: string };
