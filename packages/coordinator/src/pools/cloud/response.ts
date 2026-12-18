import { z } from "zod";

// AWS exceptions can cross realms, so match their error name rather than their constructor.
export const serviceError = z.object({ name: z.string() });

export function resourceId(value: string | undefined, field: string) {
  if (value === undefined) {
    throw new Error(`AWS response missing ${field}`);
  }

  return value;
}
