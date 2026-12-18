import type { AstNode, RuleContext } from "./ast-types.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const ZOD4_CHAIN_MESSAGES = new Map<string, string>([
  ["object.strict", "Use Zod 4 `z.strictObject(...)` instead of `z.object(...).strict()`."],
  ["strictObject.strict", "Remove redundant `.strict()` after `z.strictObject(...)`."],
  [
    "object.passthrough",
    "Use Zod 4 `z.looseObject(...)` instead of `z.object(...).passthrough()`.",
  ],
  ["string.uuid", "Use Zod 4 `z.uuid()` instead of `z.string().uuid()`."],
  ["string.email", "Use Zod 4 `z.email()` instead of `z.string().email()`."],
  ["string.url", "Use Zod 4 `z.url()` instead of `z.string().url()`."],
  ["string.datetime", "Use Zod 4 `z.iso.datetime()` instead of `z.string().datetime()`."],
  ["string.date", "Use Zod 4 `z.iso.date()` instead of `z.string().date()`."],
  ["string.time", "Use Zod 4 `z.iso.time()` instead of `z.string().time()`."],
  ["number.int", "Use Zod 4 `z.int()` instead of `z.number().int()`."],
]);

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\/__tests__\//;

function isTestFile(filename: string | undefined): boolean {
  const path = (filename ?? "").replaceAll("\\", "/");
  return TEST_FILE_RE.test(path);
}

function findZodBaseMethod(expr: AstNode | undefined): string | undefined {
  const curr = unwrapParens(expr);
  if (!curr || curr.type !== "CallExpression") {
    return undefined;
  }

  const callee = unwrapParens(curr.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return undefined;
  }

  const obj = unwrapParens(callee.object);
  if (obj?.type === "Identifier" && (obj.name === "z" || obj.name === "zod")) {
    return getPropName(callee.property) ?? undefined;
  }

  return findZodBaseMethod(obj);
}

function matchBoolStringLiteral(node: AstNode | undefined): "true" | "false" | undefined {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "Literal" || typeof expr.value !== "string") {
    return undefined;
  }

  if (expr.value === "true" || expr.value === "false") {
    return expr.value;
  }

  return undefined;
}

function extractEqBoolString(expr: AstNode | undefined): "true" | "false" | undefined {
  const bin = unwrapParens(expr);
  if (!bin || bin.type !== "BinaryExpression") {
    return undefined;
  }

  if (bin.operator !== "===" && bin.operator !== "==") {
    return undefined;
  }

  return matchBoolStringLiteral(bin.left) ?? matchBoolStringLiteral(bin.right);
}

function containsReturnOrAssignBoolean(
  node: AstNode | AstNode[] | undefined | null,
  expected: boolean,
): boolean {
  if (!node || typeof node !== "object") {
    return false;
  }

  if (Array.isArray(node)) {
    return node.some((stmt) => containsReturnOrAssignBoolean(stmt, expected));
  }

  if (node.type === "ReturnStatement") {
    const arg = unwrapParens(node.argument);
    return Boolean(arg && arg.type === "Literal" && arg.value === expected);
  }

  if (
    node.type === "ExpressionStatement" &&
    node.expression?.type === "AssignmentExpression" &&
    node.expression.operator === "="
  ) {
    const rhs = unwrapParens(node.expression.right);
    return Boolean(rhs && rhs.type === "Literal" && rhs.value === expected);
  }

  if (node.type === "BlockStatement" && Array.isArray(node.body)) {
    return node.body.some((stmt) => containsReturnOrAssignBoolean(stmt, expected));
  }

  return false;
}

function collectBoolBranches(
  node: AstNode | AstNode[] | undefined | null,
  rootFn: AstNode,
  state: { seenTrue: boolean; seenFalse: boolean },
): void {
  if (!node || typeof node !== "object") {
    return;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      collectBoolBranches(item, rootFn, state);
    }
    return;
  }

  if (
    node !== rootFn &&
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression")
  ) {
    return;
  }

  if (node.type === "IfStatement") {
    const lit = extractEqBoolString(node.test);
    if (lit === "true" && containsReturnOrAssignBoolean(node.consequent, true)) {
      state.seenTrue = true;
    }

    if (lit === "false" && containsReturnOrAssignBoolean(node.consequent, false)) {
      state.seenFalse = true;
    }
  }

  if (node.type === "ConditionalExpression") {
    const lit = extractEqBoolString(node.test);
    const branch = unwrapParens(node.consequent);
    if (lit === "true" && branch?.type === "Literal" && branch.value === true) {
      state.seenTrue = true;
    }

    if (lit === "false" && branch?.type === "Literal" && branch.value === false) {
      state.seenFalse = true;
    }
  }

  collectBoolBranches(node.body, rootFn, state);
  collectBoolBranches(node.consequent, rootFn, state);
  collectBoolBranches(node.alternate, rootFn, state);
  collectBoolBranches(node.argument, rootFn, state);
  collectBoolBranches(node.expression, rootFn, state);
}

function checkFunctionStringBool(context: RuleContext, fnNode: AstNode): void {
  if (isTestFile(context.filename) || !fnNode.body || Array.isArray(fnNode.body)) {
    return;
  }

  const state = { seenTrue: false, seenFalse: false };
  collectBoolBranches(fnNode.body, fnNode, state);

  if (state.seenTrue && state.seenFalse) {
    context.report({
      node: fnNode,
      messageId: "bespokeStringBool",
    });
  }
}

function checkSwitchStringBool(context: RuleContext, switchNode: AstNode): void {
  if (isTestFile(context.filename)) {
    return;
  }

  let seenTrue = false;
  let seenFalse = false;
  for (const switchCase of switchNode.cases ?? []) {
    const lit = matchBoolStringLiteral(switchCase.test);
    if (!lit) {
      continue;
    }

    const expected = lit === "true";
    const stmts = Array.isArray(switchCase.consequent) ? switchCase.consequent : [];
    const firstNonBreak = stmts.find((s) => s.type !== "BreakStatement");
    if (containsReturnOrAssignBoolean(firstNonBreak, expected)) {
      if (expected) {
        seenTrue = true;
      } else {
        seenFalse = true;
      }
    }
  }

  if (seenTrue && seenFalse) {
    context.report({ node: switchNode, messageId: "bespokeStringBool" });
  }
}

export const preferZod4IdiomsRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Enforce native Zod 4 constructors (`z.strictObject`, `z.looseObject`, `z.int`, `z.uuid`, `z.email`, `z.url`, `z.iso.*`, `z.enum`, `z.stringbool`) instead of Zod 3 chains and bespoke boolean string parsers.",
    },
    messages: {
      zod4Idiom: "{{hint}} Replace deprecated Zod 3 chains with native Zod 4 constructors.",
      bespokeStringBool:
        'Bespoke `"true"`/`"false"` boolean string branching detected. Use Zod 4 `z.stringbool()` instead.',
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (isTestFile(context.filename)) {
        return;
      }

      const callee = unwrapParens(node.callee);
      if (!callee || callee.type !== "MemberExpression" || callee.computed) {
        return;
      }

      const method = getPropName(callee.property);
      if (!method) {
        return;
      }

      const obj = unwrapParens(callee.object);
      if (
        obj?.type === "Identifier" &&
        (obj.name === "z" || obj.name === "zod") &&
        method === "nativeEnum"
      ) {
        context.report({
          node,
          messageId: "zod4Idiom",
          data: { hint: "Use Zod 4 `z.enum(...)` instead of `z.nativeEnum(...)`." },
        });
        return;
      }

      const rootMethod = findZodBaseMethod(obj);
      const hint = rootMethod ? ZOD4_CHAIN_MESSAGES.get(`${rootMethod}.${method}`) : undefined;
      if (hint) {
        context.report({ node, messageId: "zod4Idiom", data: { hint } });
      }
    },
    FunctionDeclaration: (node: AstNode) => checkFunctionStringBool(context, node),
    FunctionExpression: (node: AstNode) => checkFunctionStringBool(context, node),
    ArrowFunctionExpression: (node: AstNode) => checkFunctionStringBool(context, node),
    SwitchStatement: (node: AstNode) => checkSwitchStringBool(context, node),
  }),
};
