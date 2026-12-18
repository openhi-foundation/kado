import { z } from "zod";

export const StreamChunk = z.discriminatedUnion("done", [
  z.object({ done: z.literal(true) }),
  z.object({ done: z.literal(false), value: z.instanceof(Uint8Array) }),
]);
