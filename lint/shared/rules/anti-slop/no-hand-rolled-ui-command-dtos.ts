import type { AstNode, RuleContext } from "./ast-types.ts";
import { compileOptionalPattern, isNonTestProdFile, normalizePath } from "./mimicry-constants.ts";

const FORBIDDEN_ALIAS_KINDS = new Set(["TSTypeLiteral", "TSIntersectionType"]);

function isDirectExport(node: AstNode): boolean {
  return (
    node.parent?.type === "ExportNamedDeclaration" ||
    node.parent?.type === "ExportDefaultDeclaration"
  );
}

function isForbiddenTypeAlias(node: AstNode): boolean {
  const kind = node.typeAnnotation?.type;
  return typeof kind === "string" && FORBIDDEN_ALIAS_KINDS.has(kind);
}

export const noHandRolledUiCommandDtosRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          canonicalPackage: { type: "string", minLength: 1 },
          commandFilePattern: { type: "string", minLength: 1 },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description: "Disallow exported hand-rolled object DTOs in configured command modules.",
    },
    messages: {
      handRolledCommandDto:
        "Do not export hand-rolled object DTOs from this command module; define the Zod 4 schema in `{{canonicalPackage}}` and import its `z.infer` / `z.input` type.",
    },
  },
  createOnce: (context: RuleContext) => {
    const localForbiddenDtos = new Set<string>();
    let canonicalPackage = "";
    const report = (node: AstNode) =>
      context.report({ node, messageId: "handRolledCommandDto", data: { canonicalPackage } });
    const trackOrReport = (node: AstNode) => {
      if (isDirectExport(node)) {
        report(node);
        return;
      }
      const name = node.id?.type === "Identifier" ? node.id.name : undefined;
      if (name) {
        localForbiddenDtos.add(name);
      }
    };
    return {
      before: () => {
        localForbiddenDtos.clear();
        const option = context.options?.[0];
        canonicalPackage = option?.canonicalPackage ?? "@repo/types";
        const path = normalizePath(context.filename);
        return (
          isNonTestProdFile(path) &&
          compileOptionalPattern(option?.commandFilePattern, /(?!)/).test(path)
        );
      },
      TSInterfaceDeclaration: trackOrReport,
      TSTypeAliasDeclaration: (node: AstNode) => {
        if (isForbiddenTypeAlias(node)) {
          trackOrReport(node);
        }
      },
      ExportNamedDeclaration: (node: AstNode) => {
        if (node.declaration || node.source) {
          return;
        }
        for (const spec of node.specifiers ?? []) {
          const localName = spec.local?.type === "Identifier" ? spec.local.name : undefined;
          if (localName && localForbiddenDtos.has(localName)) {
            report(spec);
          }
        }
      },
    };
  },
};
