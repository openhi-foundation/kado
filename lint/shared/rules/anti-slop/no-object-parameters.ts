import type { CreateOnceRule } from "@oxlint/plugins";
import { visitBroadParameters } from "./function-contracts.ts";

export const noObjectParametersRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow object function parameters; inputs must use an owner-provided type and be parsed at their boundary.",
    },
    messages: {
      objectParameter:
        "Parameter `{{parameter}}` uses the broad `object` type. Accept a named owner type; parse external input at its boundary before calling this function.",
    },
  },
  createOnce: (context) => visitBroadParameters(context, "objectParameter"),
};
