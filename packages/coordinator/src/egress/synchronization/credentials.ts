import { z } from "zod";

/** Accept newer secret fields on rolling reads, but return only credentials. */
export const ProxyCredentials = z.object({
  user: z.string(),
  password: z.string(),
});

export type ProxyCredentials = Readonly<z.infer<typeof ProxyCredentials>>;
