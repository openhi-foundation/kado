import type { CreateOnceRule, ESTree, SourceCode } from "@oxlint/plugins";
import { assertion } from "./syntax.ts";

function hasJustification(source: SourceCode, node: ESTree.Node, marker: RegExp): boolean {
  for (
    let current: ESTree.Node | null = node;
    current && current.type !== "Program";
    current = current.parent
  ) {
    if (source.getCommentsBefore(current).some((comment) => marker.test(comment.value))) {
      return true;
    }
    const parent = current.parent;
    if (
      !parent ||
      parent.type === "BlockStatement" ||
      parent.type === "SwitchCase" ||
      parent.type === "StaticBlock" ||
      parent.type === "TSModuleBlock"
    ) {
      return false;
    }
  }
  return false;
}

function justificationPattern(markers: readonly string[]): RegExp {
  const alternatives = markers.map((marker) => marker.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`(?:^|\\s)(?:${alternatives.join("|")})\\s*:\\s*\\S`, "u");
}

export const requireSafetyCommentForTypeAssertionRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Require a nearby SAFETY comment for every TypeScript type assertion except const assertions.",
    },
    messages: {
      missingSafetyComment:
        "This type assertion has no `{{marker}}:` justification. State the checked invariant immediately before the assertion or its containing statement.",
    },
    schema: [
      {
        type: "object",
        properties: {
          markers: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ markers: ["SAFETY"] }],
  },
  createOnce(context) {
    let markers: string[];
    let pattern: RegExp;
    return {
      before() {
        const [options] = context.options;
        const value =
          options && typeof options === "object" && "markers" in options ? options.markers : null;
        const provided = Array.isArray(value)
          ? value.filter((marker) => typeof marker === "string")
          : [];
        markers = provided.length > 0 ? provided : ["SAFETY"];
        pattern = justificationPattern(markers);
      },
      "TSAsExpression, TSTypeAssertion"(node) {
        if (!assertion(node)) {
          return;
        }
        const type = node.typeAnnotation;
        if (
          type.type === "TSTypeReference" &&
          type.typeName.type === "Identifier" &&
          type.typeName.name === "const"
        ) {
          return;
        }
        if (!hasJustification(context.sourceCode, node, pattern)) {
          context.report({ node, messageId: "missingSafetyComment", data: { marker: markers[0] } });
        }
      },
    };
  },
};
