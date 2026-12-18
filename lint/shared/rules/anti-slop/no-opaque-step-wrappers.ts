import type { AstNode, RuleContext } from "./ast-types.ts";
import { isMastraSrcNonTestFile } from "./mimicry-constants.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const MUTATING_OR_IO_PREFIX_RE =
  /^(?:commit|run|execute|persist|publish|emit|retain|recall|stage|apply|render|evaluate|dispatch|fetch|call|generate)/i;

function isCreateStepOrToolCall(node: AstNode | undefined | null): boolean {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapParens(expr.callee);
  return (
    callee?.type === "Identifier" && (callee.name === "createStep" || callee.name === "createTool")
  );
}

function countAwaitCalls(node: AstNode | undefined | null, names: Set<string>): number {
  if (!node || typeof node !== "object") {
    return 0;
  }
  let count = 0;
  if (node.type === "AwaitExpression") {
    count += 1;
    const arg = unwrapParens(node.argument);
    if (arg?.type === "CallExpression") {
      const c = unwrapParens(arg.callee);
      let name: string | null | undefined;
      if (c?.type === "Identifier") {
        name = c.name;
      } else if (c?.type === "MemberExpression" && !c.computed) {
        name = getPropName(c.property);
      }
      if (name && MUTATING_OR_IO_PREFIX_RE.test(name)) {
        names.add(name);
      }
    }
  }
  const rec = node as Record<string, unknown>;
  for (const key of [
    "body",
    "declarations",
    "arguments",
    "elements",
    "expression",
    "argument",
    "left",
    "right",
    "consequent",
    "alternate",
    "init",
    "value",
  ]) {
    const child = rec[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        count += countAwaitCalls(item as AstNode, names);
      }
    } else if (child && typeof child === "object" && "type" in child) {
      count += countAwaitCalls(child as AstNode, names);
    }
  }
  if (Array.isArray(node.properties)) {
    for (const p of node.properties) {
      count += countAwaitCalls(p, names);
    }
  }
  return count;
}

function getReturnedExpr(body: AstNode | AstNode[] | undefined): AstNode | undefined {
  if (!body) {
    return undefined;
  }
  if (!Array.isArray(body)) {
    if (body.type === "BlockStatement" && Array.isArray(body.body) && body.body.length === 1) {
      const stmt = body.body[0];
      return stmt?.type === "ReturnStatement" ? stmt.argument : undefined;
    }
    return body;
  }
  return undefined;
}

function checkClosureStepFactory(context: RuleContext, fnNode: AstNode): void {
  const p = fnNode.parent;
  if (p?.type === "Property" && getPropName(p.key) === "shouldPersistSnapshot") {
    return;
  }
  if (isCreateStepOrToolCall(getReturnedExpr(fnNode.body))) {
    // Allow top-level `export const createFooTool = (host) => createTool(...)`; block closure `createStep` factories.
    const ret = unwrapParens(getReturnedExpr(fnNode.body));
    const callee = ret?.callee;
    if (callee?.type === "Identifier" && callee.name === "createStep") {
      context.report({ node: fnNode, messageId: "closureStepFactory" });
    }
  }
}

function checkExecuteProperty(context: RuleContext, callNode: AstNode): void {
  const arg0 = unwrapParens(callNode.arguments?.[0]);
  if (!arg0 || arg0.type !== "ObjectExpression") {
    return;
  }
  const execProp = (arg0.properties ?? []).find(
    (p) => !p.computed && getPropName(p.key) === "execute",
  ) as (AstNode & { value?: AstNode }) | undefined;
  if (!execProp?.value) {
    return;
  }
  const mutCalls = new Set<string>();
  const awaits = countAwaitCalls(execProp.value.body as AstNode, mutCalls);
  if (awaits >= 3 || mutCalls.size >= 2) {
    context.report({ node: execProp, messageId: "opaqueStepWrapper" });
  }
}

export const noOpaqueStepWrappersRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow multi-stage opaque TS wrappers inside single createStep/createTool execute handlers or closure createStep factories.",
    },
    messages: {
      closureStepFactory:
        "Closure factories returning `createStep(...)` are banned; define static module-level steps for Mastra Observability.",
      opaqueStepWrapper:
        "Single createStep/createTool execute handler combines multiple I/O or mutating stages; decompose into atomic observable Mastra steps or a DynamicWorkflowGraph.",
    },
  },
  createOnce: (context: RuleContext) => ({
    NewExpression: (node: AstNode) => {
      if (!isMastraSrcNonTestFile(context.filename)) {
        return;
      }
      if (node.callee?.type === "Identifier" && node.callee.name === "Workflow") {
        context.report({ node, messageId: "opaqueStepWrapper" });
      }
    },
    FunctionDeclaration: (node: AstNode) => {
      if (isMastraSrcNonTestFile(context.filename)) {
        checkClosureStepFactory(context, node);
      }
    },
    ArrowFunctionExpression: (node: AstNode) => {
      if (isMastraSrcNonTestFile(context.filename)) {
        checkClosureStepFactory(context, node);
      }
    },
    CallExpression: (node: AstNode) => {
      if (isMastraSrcNonTestFile(context.filename) && isCreateStepOrToolCall(node)) {
        checkExecuteProperty(context, node);
      }
    },
  }),
};
