import { z } from "zod";

/**
 * Named logins a QA run can use, such as a staging account. Values live in
 * the installation's secret store; Kado's records only ever hold names,
 * descriptions and field names. Only QA runs get the values.
 */

/** Lowercase letters, digits and dashes, up to 40. */
export const SecretName = z
  .string()
  .regex(/^[a-z0-9-]{1,40}$/, "lowercase letters, digits and dashes, up to 40");

/** A field of a secret, such as username or password. */
export const SecretField = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,39}$/,
    "a lowercase field name, such as username or password",
  );

export const MAX_SECRET_FIELDS = 10;
export const MAX_SECRET_VALUE = 4_000;

/** What Kado keeps about a secret, never its values. */
export const SecretMetadata = z.object({
  owner: z.string(),
  name: SecretName,
  description: z.string().max(500).default(""),
  fields: z.array(SecretField),
  createdBy: z.string(),
  updatedAt: z.string(),
});
export type SecretMetadata = z.infer<typeof SecretMetadata>;

/** `kado secret set`: the values go straight to the secret store. */
export const SetSecretRequest = z
  .object({
    description: z.string().max(500).optional(),
    fields: z
      .record(SecretField, z.string().min(1).max(MAX_SECRET_VALUE))
      .refine(
        (fields) =>
          Object.keys(fields).length > 0 &&
          Object.keys(fields).length <= MAX_SECRET_FIELDS,
        `between 1 and ${MAX_SECRET_FIELDS} fields`,
      ),
  })
  .strict();
export type SetSecretRequest = z.infer<typeof SetSecretRequest>;

/** Values shorter than this aren't redacted: they'd match ordinary words. */
export const MIN_REDACTED_LENGTH = 4;

export const REDACTED = "[secret]";

/**
 * Text with every secret value in it replaced, longest first so one value
 * inside another goes whole. Values shorter than four characters stay.
 */
export const redact = (text: string, values: ReadonlyArray<string>): string => {
  const found = [
    ...new Set(values.filter((v) => v.length >= MIN_REDACTED_LENGTH)),
  ].sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of found) out = out.split(value).join(REDACTED);
  return out;
};

/** Every value of a run's secrets, for `redact`. */
export const secretValues = (
  secrets: ReadonlyArray<{ readonly fields: Record<string, string> }>,
): Array<string> => secrets.flatMap((s) => Object.values(s.fields));

/**
 * The environment variable an agent reads one field from:
 * KADO_SECRET_<NAME>_<FIELD>, upper snake case.
 */
export const secretEnvName = (name: string, field: string): string =>
  `KADO_SECRET_${name}_${field}`.toUpperCase().replace(/[^A-Z0-9_]/g, "_");

/** The card label that asks for the browser and the board's QA login. */
export const BROWSER_LABEL = "browser";

/**
 * Whether a card's labels (comma separated, as the task source keeps them)
 * ask its build run for the browser. Labels are the team's to set; the
 * card's text is not read.
 */
export const labelsAskForBrowser = (labels: string | undefined): boolean =>
  (labels ?? "")
    .split(",")
    .some((l) => l.trim().toLowerCase() === BROWSER_LABEL);
