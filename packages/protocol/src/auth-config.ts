import { z } from "zod";

/**
 * Features an installation may offer. `kado` says "not available in this
 * installation" for one that isn't listed. Unknown names pass through, so a
 * newer installation can list features this `kado` has never heard of.
 */
export const KNOWN_FEATURES = {
  chat: "kado chat",
  "builtin-contextnest": "the built-in ContextNest nest",
  contextnest: "connecting a ContextNest nest",
  "gfl-workflows": "GFL workflows",
} as const;

/**
 * What a public installation says about itself at `GET /v1/auth/config`, so
 * one `kado` can sign in to any of them.
 */
/**
 * A path on the installation itself: `/…`, never `//host` or a full URL, and
 * no backslash, control character or whitespace (URL parsers strip tabs and
 * newlines, so `/\t/evil.example` would otherwise become `//evil.example`).
 */
const SamePath = z
  .string()
  .refine(
    (p) =>
      p.startsWith("/") &&
      !p.startsWith("//") &&
      !/[\u0000-\u001f\u007f\s\\]/.test(p),
    {
      message: "must be a path on the installation, starting with a single /",
    },
  );

export const AuthConfig = z.object({
  name: z.string(),
  /** How `kado login` signs in; `github` is the device flow on `deviceStart`. */
  signIn: z.object({
    method: z.string(),
    deviceStart: SamePath.optional(),
    deviceToken: SamePath.optional(),
  }),
  /** The protocol versions the installation speaks. */
  apiVersion: z.object({ min: z.number().int(), max: z.number().int() }),
  features: z.array(z.string()),
  /** True for Kado Cloud: operator commands don't run against it. */
  hosted: z.boolean(),
  /** The install one-liner, with this installation's host filled in. */
  install: z.string().optional(),
});
export type AuthConfig = z.infer<typeof AuthConfig>;
