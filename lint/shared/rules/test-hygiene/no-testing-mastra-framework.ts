import { getPropName, getStaticString, isExpectCall, unwrapParens } from "./ast-types.ts";
import type { AstNode, RuleContext } from "./ast-types.ts";

const MASTRA_AGENT_METHODS = new Set([
  "getDeclaredSchedules",
  "getDefaultOptions",
  "getConfiguredProcessorIds",
  "getMemory",
]);

const BOUNDARY_TYPES = new Set([
  "BlockStatement",
  "Program",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function isStepTestFile(filename: string | undefined): boolean {
  if (!filename) {
    return false;
  }
  return filename.endsWith(".step.test.ts") || filename.endsWith(".step.test.tsx");
}

function isMastraApiCall(node: AstNode): boolean {
  const callee = node.callee;
  if (!callee) {
    return false;
  }
  if (callee.type === "Identifier" && callee.name === "isDurableAgent") {
    return true;
  }
  if (callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }
  const method = getPropName(callee.property);
  return Boolean(method && MASTRA_AGENT_METHODS.has(method));
}

function isInsideExpectArgs(node: AstNode): boolean {
  let curr: AstNode | null | undefined = node;
  let parent = node.parent;
  while (parent) {
    if (isExpectCall(parent) && Boolean(parent.arguments?.includes(curr))) {
      return true;
    }
    if (BOUNDARY_TYPES.has(parent.type)) {
      return false;
    }
    curr = parent;
    parent = parent.parent;
  }
  return false;
}

function isCreateWorkflowCallee(callee: AstNode | undefined): boolean {
  if (!callee) {
    return false;
  }
  if (callee.type === "Identifier") {
    return callee.name === "createWorkflow";
  }
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    getPropName(callee.property) === "createWorkflow"
  );
}

function hasTestWorkflowId(arg: AstNode | undefined): boolean {
  const obj = unwrapParens(arg);
  if (!obj || obj.type !== "ObjectExpression") {
    return false;
  }
  return (obj.properties ?? []).some((prop) => {
    if (prop.type !== "Property" || prop.computed || getPropName(prop.key) !== "id") {
      return false;
    }
    const idValue = getStaticString(prop.value as AstNode | undefined);
    return Boolean(idValue && idValue.startsWith("test-"));
  });
}

export const noTestingMastraFrameworkRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow unit tests asserting on Mastra framework internals or wrapping steps in test workflows.",
    },
    messages: {
      mastraApiInExpect:
        "Do not assert on Mastra framework APIs (`isDurableAgent`, `getDeclaredSchedules`, `getDefaultOptions`, `getConfiguredProcessorIds`, `getMemory`) inside `expect(...)`.",
      createWorkflowInStepTest:
        'Do not call `createWorkflow({ id: "test-..." })` inside `*.step.test.ts`; invoke the step handler directly instead of testing Mastra workflow execution.',
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (isMastraApiCall(node) && isInsideExpectArgs(node)) {
        context.report({ node, messageId: "mastraApiInExpect" });
        return;
      }
      if (
        isStepTestFile(context.filename) &&
        isCreateWorkflowCallee(node.callee) &&
        hasTestWorkflowId(node.arguments?.[0])
      ) {
        context.report({ node, messageId: "createWorkflowInStepTest" });
      }
    },
  }),
};
