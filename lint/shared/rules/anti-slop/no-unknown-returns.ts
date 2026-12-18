import type { CreateOnceRule } from "@oxlint/plugins";
import { includesUnknown, visitSignatures } from "./function-contracts.ts";

export const noUnknownReturnsRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow functions whose explicit return contract is unknown or Promise<unknown>.",
    },
    messages: {
      unknownReturn:
        "This function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type.",
    },
  },
  createOnce: (context) =>
    visitSignatures((signature) => {
      const node = signature.returnType?.typeAnnotation;
      if (node && includesUnknown(node, "return")) {
        context.report({ node, messageId: "unknownReturn" });
      }
    }),
};
