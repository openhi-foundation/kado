import type { CreateOnceRule } from "@oxlint/plugins";
import { includesUnknown } from "./function-contracts.ts";

export const noUnknownTypeAliasesRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow type aliases whose resolved type is unknown; unknown must remain visible at an allowed boundary.",
    },
    messages: {
      unknownAlias:
        "Type alias `{{alias}}` hides `unknown`. Keep `unknown` explicit at the parsing boundary or on an allowed `cause` field; otherwise use the parsed owner type.",
    },
  },
  createOnce: (context) => ({
    TSTypeAliasDeclaration(node) {
      if (includesUnknown(node.typeAnnotation, "resolve")) {
        context.report({ node, messageId: "unknownAlias", data: { alias: node.id.name } });
      }
    },
  }),
};
