import type { AstNode, RuleContext } from "./ast-types.ts";
import { isNonTestProdFile, normalizePath } from "./mimicry-constants.ts";

export const noDuplicateSsotTypesRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          canonicalPackage: { type: "string", minLength: 1 },
          canonicalTypes: { type: "array", items: { type: "string", minLength: 1 } },
          protectedPathPrefixes: { type: "array", items: { type: "string", minLength: 1 } },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description: "Disallow redeclaring configured canonical types in protected directories.",
    },
    messages: {
      duplicateSsotType:
        "Duplicate domain contract '{{name}}': import or re-export this canonical type from '{{canonicalPackage}}' (ssot-types).",
    },
  },
  createOnce: (context: RuleContext) => {
    let canonicalPackage = "";
    let canonicalTypes: readonly string[] = [];
    const check = (node: AstNode) => {
      const name = node.id?.type === "Identifier" ? node.id.name : undefined;
      if (name && canonicalTypes.includes(name)) {
        context.report({ node, messageId: "duplicateSsotType", data: { name, canonicalPackage } });
      }
    };

    return {
      before: () => {
        const option = context.options?.[0];
        canonicalPackage = option?.canonicalPackage ?? "@repo/types";
        canonicalTypes = option?.canonicalTypes ?? [];
        const path = `/${normalizePath(context.filename)}`;
        return (
          canonicalTypes.length > 0 &&
          isNonTestProdFile(context.filename) &&
          (option?.protectedPathPrefixes ?? []).some((prefix) =>
            path.includes(`/${prefix.replace(/\/$/, "")}/`),
          )
        );
      },
      TSInterfaceDeclaration: check,
      TSTypeAliasDeclaration: check,
    };
  },
};
