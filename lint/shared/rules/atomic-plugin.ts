// Structural rules oxlint lacks:
// switch cases only route to a handler; loop bodies only delegate to a helper.
type Node = {
  type: string;
  name?: string;
  callee?: Node;
  arguments?: Node[];
  object?: Node;
  parent?: Node;
  expression?: Node;
  argument?: Node;
  body?: Node | Node[];
  consequent?: Node[];
  test?: Node | null;
};
type Context = { report: (d: { node: Node; message: string }) => void };
type Predicate = (n: Node) => boolean;

const isCallExpr: Predicate = (n) =>
  n.type === "CallExpression" ||
  (n.type === "ChainExpression" && n.expression?.type === "CallExpression");
const isCall: Predicate = (n) => n.type === "ExpressionStatement" && isCallExpr(n.expression ?? n);
const isAwaitedCall: Predicate = (n) =>
  n.type === "ExpressionStatement" &&
  n.expression?.type === "AwaitExpression" &&
  isCallExpr(n.expression.argument ?? n);
const isReturn: Predicate = (n) => n.type === "ReturnStatement";
const isBreak: Predicate = (n) => n.type === "BreakStatement";
const isDecl: Predicate = (n) => n.type === "VariableDeclaration";

const anyOf =
  (...ps: Predicate[]): Predicate =>
  (n) =>
    ps.some((p) => p(n));
const isRouterStatement = anyOf(isReturn, isBreak, isCall, isAwaitedCall);
const isDelegateStatement = anyOf(isCall, isAwaitedCall, isDecl);

const blockBody = (n: Node | Node[] | undefined): Node[] => {
  if (!n) {
    return [];
  }

  if (Array.isArray(n)) {
    return n;
  }

  return n.type === "BlockStatement" && Array.isArray(n.body) ? n.body : [n];
};

const caseStatements = (c: Node): Node[] => {
  const body = c.consequent ?? [];
  return body.length === 1 && body[0]?.type === "BlockStatement" ? blockBody(body[0]) : body;
};

const ROUTER_MSG =
  "Switch cases must be pure routers that only invoke a dedicated handler function.";
const LOOP_MSG = "Loop bodies must delegate directly to a dedicated helper function.";

type Check = { ok: Predicate; message: string };
const ROUTER: Check = { ok: isRouterStatement, message: ROUTER_MSG };
const LOOP: Check = { ok: isDelegateStatement, message: LOOP_MSG };

const reportFirst = (context: Context, nodes: Node[], check: Check): void => {
  const bad = nodes.find((s) => !check.ok(s));
  if (bad) {
    context.report({ node: bad, message: check.message });
  }
};

const switchCaseRouter = {
  meta: { type: "problem", docs: { description: "switch cases only route to a handler" } },
  create: (context: Context) => ({
    SwitchCase: (node: Node) => {
      const statements = caseStatements(node);
      if (!node.test && statements.length === 1 && statements[0]?.type === "ThrowStatement") {
        return;
      }
      reportFirst(context, statements, ROUTER);
    },
  }),
};

const loopBodyDelegates = {
  meta: { type: "problem", docs: { description: "loop bodies only call a helper" } },
  create: (context: Context) => {
    const check = (node: Node): void => reportFirst(context, blockBody(node.body), LOOP);

    return {
      ForOfStatement: check,
      ForInStatement: check,
      ForStatement: check,
      WhileStatement: check,
      DoWhileStatement: check,
    };
  },
};

const rootName = (n: Node | undefined): string => {
  let current = n;
  while (current) {
    if (current.type === "Identifier") {
      return current.name ?? "";
    }
    current = current.object ?? current.callee;
  }
  return "";
};

const COND_MSG = "Avoid conditionals inside tests; split cases or use test.each.";
const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

const makeTestCondVisitor = (context: Context) => {
  const flag = (node: Node): void => {
    let fn = node.parent;
    while (fn && !FUNCTION_TYPES.has(fn.type)) {
      fn = fn.parent;
    }

    const call = fn?.parent;
    if (call?.type !== "CallExpression" || call.arguments?.[1] !== fn) {
      return;
    }

    const name = rootName(call.callee);
    if (name === "test" || name === "it") {
      context.report({ node, message: COND_MSG });
    }
  };

  return {
    IfStatement: flag,
    SwitchStatement: flag,
    ConditionalExpression: flag,
  };
};

const noConditionalInTest = {
  meta: { type: "problem", docs: { description: "no conditionals in tests" } },
  create: makeTestCondVisitor,
};

export default {
  meta: { name: "atomic" },
  rules: {
    "switch-case-router": switchCaseRouter,
    "loop-body-delegates": loopBodyDelegates,
    "no-conditional-in-test": noConditionalInTest,
  },
};
