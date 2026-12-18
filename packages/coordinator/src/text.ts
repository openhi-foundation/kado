import { z } from "zod";

/** Text from a model input or stored field; structured values are not text. */
export const textValue = z
  .union([z.string(), z.number(), z.boolean(), z.bigint()])
  .transform(String)
  .catch("");
