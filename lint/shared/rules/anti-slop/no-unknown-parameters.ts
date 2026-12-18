import type { CreateOnceRule } from "@oxlint/plugins";
import { visitBroadParameters } from "./function-contracts.ts";

export const noUnknownParametersRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow explicitly unknown function parameters except `cause`, type-predicate subjects, and inline promise rejection reasons; decode unknown input at its I/O boundary instead.",
    },
    messages: {
      unknownParameter:
        "Parameter `{{parameter}}` accepts unparsed `unknown`. Parse external inputs at the boundary with Zod 4 (`schema.safeParse(...)`, `z.discriminatedUnion`, `z.json()`). Do NOT silence this with a dummy `x is T` type predicate, `Object.prototype.toString`, unvalidated `JSON.parse`, or smuggling `unknown` function types into `*.types.ts` / `*.test-d.ts` files.",
    },
  },
  createOnce: (context) => visitBroadParameters(context, "unknownParameter"),
};
