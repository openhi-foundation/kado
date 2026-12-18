import { getNodeIdentifierName } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const BOOLEAN_SETTER_RE = /^set(?:Is|Has)[A-Z]\w*$/;

const extractSetterCallName = (stmt: Node): string | undefined => {
  if (stmt.type !== "ExpressionStatement" || stmt.expression?.type !== "CallExpression") {
    return undefined;
  }

  const calleeName = getNodeIdentifierName(stmt.expression.callee);
  if (!calleeName || !BOOLEAN_SETTER_RE.test(calleeName)) {
    return undefined;
  }

  return calleeName;
};

export const noMultiFlagStatePatch = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow calling >=3 setIs*/setHas* boolean state setters in a single block to simulate a transition.",
    },
  },
  createOnce: (context: Context) => ({
    BlockStatement: (node: Node) => {
      const statements = Array.isArray(node.body) ? node.body : [];
      const seen = new Set<string>();
      let thirdNode: Node | undefined;

      for (const stmt of statements) {
        const setterName = extractSetterCallName(stmt);
        if (!setterName) {
          continue;
        }

        seen.add(setterName);
        if (seen.size === 3 && !thirdNode) {
          thirdNode = stmt;
        }
      }

      if (seen.size >= 3 && thirdNode) {
        context.report({
          node: thirdNode,
          message: `Multi-flag state transition detected (${seen.size} setIs*/setHas* calls in one block). Model transitions as a single discriminated union state or XState event.`,
        });
      }
    },
  }),
};
