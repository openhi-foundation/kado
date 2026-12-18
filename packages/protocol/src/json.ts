import { z } from "zod";

/** Any JSON-serializable value (Zod 4 built-in recursive JSON schema). */
export const JsonValue = z.json();
export type JsonValue = z.infer<typeof JsonValue>;
