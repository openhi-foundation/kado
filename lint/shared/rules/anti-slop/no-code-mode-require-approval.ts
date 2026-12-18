import type { AstNode, RuleContext } from "./ast-types.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

function isCreateCodeMode(callee: AstNode | undefined): boolean {
  const expr = unwrapParens(callee);
  if (!expr) {
    return false;
  }

  if (expr.type === "Identifier" && expr.name === "createCodeMode") {
    return true;
  }

  return (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    getPropName(expr.property) === "createCodeMode"
  );
}

function findRequireApproval(node: AstNode | undefined): AstNode | null {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "ObjectExpression") {
    return null;
  }

  for (const prop of expr.properties ?? []) {
    if (prop.type !== "Property") {
      continue;
    }

    const propVal = (prop as AstNode & { value?: AstNode }).value;
    const key = getPropName(prop.key);
    if (key === "requireApproval" && propVal?.type === "Literal" && propVal.value === true) {
      return prop;
    }

    const nested = findRequireApproval(propVal);
    if (nested) {
      return nested;
    }
  }

  return null;
}

export const noCodeModeRequireApprovalRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban `requireApproval: true` inside `createCodeMode({ tools })` configurations where HITL approval is bypassed.",
    },
    messages: {
      noCodeModeRequireApproval:
        "requireApproval: true is a NO-OP inside Code Mode — model-authored code runs un-gated. Remove the tool from createCodeMode or drop the misleading flag.",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (!isCreateCodeMode(node.callee)) {
        return;
      }

      for (const arg of node.arguments ?? []) {
        const hit = findRequireApproval(arg);
        if (hit) {
          context.report({ node: hit, messageId: "noCodeModeRequireApproval" });
          return;
        }
      }
    },
  }),
};
