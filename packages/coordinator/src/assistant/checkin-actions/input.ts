import { z } from "zod";
import type { Tool } from "../assistant";
import type { checkinTools } from "../checkin-tools";

export type CheckinInput = Parameters<Tool["run"]>[0];

export type CheckinServices = Pick<
  Parameters<typeof checkinTools>[0],
  "github" | "coordinator"
> & {
  readonly deps: Parameters<typeof checkinTools>[0];
  readonly now: () => Date;
  readonly NUDGES_PER_CHECKIN: number;
  readonly NUDGE_EVERY_WORKING_DAYS: number;
  readonly MAX_RETRIES: number;
};

export const str = (description: string) => ({ type: "string", description });

/** Boards go by their names; "owner/number" works too. */
export const BOARD = "the board's name, as people call it (or owner/number)";

export const object = (
  properties: Tool["spec"]["inputSchema"],
  required: Array<string> = [],
) => ({ type: "object", properties, required });

export const logins = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});

export const loginName = z.coerce
  .string()
  .overwrite((login) => login.replace(/^@/, ""));

export const loginNames = z.array(loginName);

// The tools read named fields: primitives and arrays have none, but a
// nullish entry cannot be read at all and must still be rejected.
export const checkinItems = z.array(
  z
    .unknown()
    .refine((entry) => entry !== null && entry !== undefined, {
      error: "Cannot read a check-in item from a nullish entry",
    })
    .pipe(z.looseObject({}).catch({})),
);
