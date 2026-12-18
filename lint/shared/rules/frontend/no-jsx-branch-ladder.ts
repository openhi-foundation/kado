import { unwrapParens } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const isJsxNode = (raw: Node | undefined): boolean => {
  const node = unwrapParens(raw);
  return node?.type === "JSXElement" || node?.type === "JSXFragment";
};

const statementReturnsJsx = (stmt: Node | undefined | null): boolean => {
  if (!stmt) {
    return false;
  }
  if (stmt.type === "ReturnStatement") {
    return isJsxNode(stmt.argument as Node | undefined);
  }
  if (stmt.type === "BlockStatement" && Array.isArray(stmt.body)) {
    return stmt.body.some(statementReturnsJsx);
  }
  return false;
};

const isKeyEqualityCheck = (test: Node | undefined): boolean => {
  const expr = unwrapParens(test);
  if (!expr || expr.type !== "BinaryExpression") {
    return false;
  }
  if (expr.operator !== "===" && expr.operator !== "==" && expr.operator !== "!==") {
    return false;
  }
  return expr.left?.type === "Literal" || expr.right?.type === "Literal";
};

const isElseIfJsxLadder = (node: Node): boolean => {
  if (node.alternate?.type !== "IfStatement") {
    return false;
  }
  return (
    statementReturnsJsx(node.consequent as Node | undefined) &&
    statementReturnsJsx(node.alternate.consequent as Node | undefined)
  );
};

const checkConsecutiveIfs = (context: Context, statements: Node[]): void => {
  let keyStreak = 0;
  for (const stmt of statements) {
    if (
      stmt.type === "IfStatement" &&
      !stmt.alternate &&
      statementReturnsJsx(stmt.consequent as Node | undefined) &&
      isKeyEqualityCheck(stmt.test)
    ) {
      keyStreak += 1;
      if (keyStreak === 2) {
        context.report({
          node: stmt,
          message:
            "Consecutive key-matching if (...) return <JSX> ladder detected. Replace with a typed component map or lookup table.",
        });
      }
      continue;
    }
    keyStreak = 0;
  }
};

export const noJsxBranchLadder = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow switch cases returning JSX or if/else-if JSX branch ladders.",
    },
  },
  createOnce: (context: Context) => ({
    SwitchCase: (node: Node) => {
      const statements = Array.isArray(node.consequent) ? node.consequent : [];
      if (statements.some(statementReturnsJsx)) {
        context.report({
          node,
          message: "Switch case returning JSX detected. Replace with a typed component map.",
        });
      }
    },
    IfStatement: (node: Node) => {
      if (node.parent?.type !== "IfStatement" && isElseIfJsxLadder(node)) {
        context.report({
          node,
          message:
            "if / else if JSX branch ladder detected. Replace with a typed component map or early returns.",
        });
      }
    },
    BlockStatement: (node: Node) => {
      if (Array.isArray(node.body)) {
        checkConsecutiveIfs(context, node.body);
      }
    },
  }),
};
