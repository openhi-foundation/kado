import { getJsxAttrName, getNodeIdentifierName } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const DOMAIN_ENTITIES = new Set([
  "item",
  "account",
  "contact",
  "project",
  "workspace",
  "agent",
  "session",
  "meeting",
  "workflow",
  "skill",
  "thread",
  "user",
  "proposal",
  "task",
  "event",
  "plan",
  "property",
  "retailer",
  "customer",
  "enrollment",
  "deal",
  "case",
  "record",
  "invoice",
  "order",
  "organization",
]);

const ENTITY_CALLBACK_RE =
  /^on[A-Z]\w*(?:Property|Plan|Retailer|Customer|Enrollment|User|Item|Account|Contact|Deal|Project|Task|Workflow|Case|Record|Invoice|Order|Organization)$/;

const STORE_OR_QUERY_HOOK_RE = /^use[A-Z]\w*(?:Query|Mutation|Store|Selector|Actor)/;

const NON_VALUE_EXPR_TYPES = new Set([
  "Identifier",
  "MemberExpression",
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

const collectNodes = (root: Node | undefined | null, visit: (n: Node) => void): void => {
  if (!root || typeof root !== "object") {
    return;
  }

  visit(root);

  const children: Array<Node | undefined | null> = [
    root.expression,
    root.init,
    root.callee,
    root.test,
    root.alternate,
    root.left,
    root.right,
    root.object,
    root.property,
    root.openingElement,
  ];

  for (const child of children) {
    if (child) {
      collectNodes(child, visit);
    }
  }

  if (Array.isArray(root.body)) {
    for (const stmt of root.body) {
      collectNodes(stmt, visit);
    }
  } else if (root.body) {
    collectNodes(root.body, visit);
  }

  if (Array.isArray(root.consequent)) {
    for (const stmt of root.consequent) {
      collectNodes(stmt, visit);
    }
  } else if (root.consequent) {
    collectNodes(root.consequent, visit);
  }

  if (Array.isArray(root.declarations)) {
    for (const decl of root.declarations) {
      collectNodes(decl, visit);
    }
  }

  if (Array.isArray(root.arguments)) {
    for (const arg of root.arguments) {
      collectNodes(arg, visit);
    }
  }

  if (Array.isArray(root.children)) {
    for (const child of root.children) {
      collectNodes(child, visit);
    }
  }

  if (Array.isArray(root.attributes)) {
    for (const attr of root.attributes) {
      collectNodes(attr, visit);
    }
  }
};

const isNonLeafComponentBody = (fnNode: Node): boolean => {
  let hasCustomChild = false;
  let hasStoreHook = false;

  collectNodes(fnNode.body && !Array.isArray(fnNode.body) ? fnNode.body : undefined, (n) => {
    if (n.type === "JSXOpeningElement") {
      const tagName = getNodeIdentifierName(n);
      if (tagName && /^[A-Z]/.test(tagName)) {
        hasCustomChild = true;
      }
    }

    if (n.type === "CallExpression") {
      const calleeName = getNodeIdentifierName(n.callee);
      if (calleeName && STORE_OR_QUERY_HOOK_RE.test(calleeName)) {
        hasStoreHook = true;
      }
    }
  });

  return hasCustomChild || hasStoreHook;
};

const findDrilledEntityPropInParam = (param: Node | undefined): string | undefined => {
  if (!param) {
    return undefined;
  }

  if (param.type === "ObjectPattern" && Array.isArray(param.properties)) {
    for (const prop of param.properties) {
      if (prop.type !== "Property") {
        continue;
      }
      const keyName = getNodeIdentifierName(prop.key);
      if (keyName && DOMAIN_ENTITIES.has(keyName)) {
        return keyName;
      }
    }
  }

  const typeAnn = param.typeAnnotation?.typeAnnotation;
  if (typeAnn?.type === "TSTypeLiteral" && Array.isArray(typeAnn.members)) {
    for (const member of typeAnn.members) {
      if (member.type !== "TSPropertySignature") {
        continue;
      }
      const keyName = getNodeIdentifierName(member.key);
      if (keyName && DOMAIN_ENTITIES.has(keyName)) {
        return keyName;
      }
    }
  }

  return undefined;
};

const checkComponentFunction = (context: Context, name: string | undefined, fnNode: Node): void => {
  if (!name || !/^[A-Z]/.test(name)) {
    return;
  }

  const firstParam = fnNode.params?.[0];
  const entityProp = findDrilledEntityPropInParam(firstParam);

  if (!entityProp) {
    return;
  }

  if (isNonLeafComponentBody(fnNode)) {
    context.report({
      node: firstParam ?? fnNode,
      message: `Non-leaf component "${name}" accepts full domain entity prop "${entityProp}". Pass "${entityProp}Id" and select/query data at the leaf or feature boundary.`,
    });
  }
};

export const noEntityPropDrilling = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Pass entity IDs instead of full domain entity objects or entity-update callbacks as props.",
    },
  },
  createOnce: (context: Context) => ({
    JSXAttribute: (node: Node) => {
      const attrName = getJsxAttrName(node);

      if (!attrName) {
        return;
      }

      const val =
        typeof node.value === "object" && node.value !== null ? (node.value as Node) : undefined;
      if (!val || val.type !== "JSXExpressionContainer") {
        return;
      }

      const expr = val.expression;
      if (!expr || !NON_VALUE_EXPR_TYPES.has(expr.type)) {
        return;
      }

      if (
        DOMAIN_ENTITIES.has(attrName) &&
        (expr.type === "Identifier" || expr.type === "MemberExpression")
      ) {
        context.report({
          node,
          message: `Pass entity IDs (e.g. ${attrName}Id) instead of full domain entity object ("${attrName}") to prevent unnecessary re-renders and tight coupling.`,
        });
        return;
      }

      if (ENTITY_CALLBACK_RE.test(attrName)) {
        context.report({
          node,
          message: `Avoid drilling entity callback "${attrName}". Colocate the mutation hook at the feature/leaf or pass a narrow intent callback.`,
        });
      }
    },
    FunctionDeclaration: (node: Node) => {
      checkComponentFunction(context, getNodeIdentifierName(node.id), node);
    },
    VariableDeclarator: (node: Node) => {
      if (
        node.init &&
        (node.init.type === "ArrowFunctionExpression" || node.init.type === "FunctionExpression")
      ) {
        checkComponentFunction(context, getNodeIdentifierName(node.id), node.init);
      }
    },
  }),
};
