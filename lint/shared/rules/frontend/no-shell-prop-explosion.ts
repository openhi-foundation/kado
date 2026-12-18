import { getNodeIdentifierName } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const SHELL_TYPE_NAME_RE = /(?:Shell|Layout|PageWrapper)Props$/;
const SHELL_COMPONENT_NAME_RE = /(?:Shell|Layout|PageWrapper)$/;

const VARIANT_PROP_RE =
  /^(?:show[A-Z]|hide[A-Z]|with[A-Z]|enable[A-Z]|is[A-Z]|has[A-Z]|.*Label$|entityType$|headerActions$|footerActions$)/;

const EXEMPT_SHELL_PROPS = new Set([
  "children",
  "className",
  "title",
  "isOpen",
  "isFullscreen",
  "isSelected",
  "isHovered",
  "isDirty",
  "isValid",
  "isFocused",
  "isCollapsed",
  "isPinned",
  "isExpanded",
  "isMuted",
]);

const isVariantPropName = (name: string | undefined): boolean =>
  Boolean(name && !EXEMPT_SHELL_PROPS.has(name) && VARIANT_PROP_RE.test(name));

const countVariantMembers = (members: Node[] | undefined): number => {
  if (!Array.isArray(members)) {
    return 0;
  }

  let count = 0;

  for (const member of members) {
    if (member.type !== "TSPropertySignature") {
      continue;
    }
    if (isVariantPropName(getNodeIdentifierName(member.key))) {
      count += 1;
    }
  }

  return count;
};

const countVariantParamProps = (param: Node | undefined): number => {
  if (!param) {
    return 0;
  }

  if (param.type === "ObjectPattern" && Array.isArray(param.properties)) {
    let count = 0;
    for (const prop of param.properties) {
      if (prop.type === "Property" && isVariantPropName(getNodeIdentifierName(prop.key))) {
        count += 1;
      }
    }
    return count;
  }

  const typeAnn = param.typeAnnotation?.typeAnnotation;
  if (typeAnn?.type === "TSTypeLiteral") {
    return countVariantMembers(typeAnn.members);
  }

  return 0;
};

const reportExplosion = (context: Context, node: Node, name: string, count: number): void => {
  context.report({
    node,
    message: `Shell/Layout prop explosion on "${name}" (${count} page-variant configuration props). Split into per-view facades composing shared hooks and layout primitives.`,
  });
};

export const noShellPropExplosion = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow *Shell/*Layout components or props accumulating >=4 page-variant toggle/label/entity configuration props.",
    },
  },
  createOnce: (context: Context) => ({
    TSInterfaceDeclaration: (node: Node) => {
      const name = getNodeIdentifierName(node.id);
      if (!name || !SHELL_TYPE_NAME_RE.test(name)) {
        return;
      }

      const bodyNode = Array.isArray(node.body) ? undefined : node.body;
      const members = Array.isArray(bodyNode?.body) ? bodyNode.body : undefined;
      const count = countVariantMembers(members);

      if (count >= 4) {
        reportExplosion(context, node, name, count);
      }
    },
    TSTypeAliasDeclaration: (node: Node) => {
      const name = getNodeIdentifierName(node.id);
      if (!name || !SHELL_TYPE_NAME_RE.test(name)) {
        return;
      }

      if (node.typeAnnotation?.type === "TSTypeLiteral") {
        const count = countVariantMembers(node.typeAnnotation.members);
        if (count >= 4) {
          reportExplosion(context, node, name, count);
        }
      }
    },
    FunctionDeclaration: (node: Node) => {
      const name = getNodeIdentifierName(node.id);
      if (!name || !SHELL_COMPONENT_NAME_RE.test(name)) {
        return;
      }

      const count = countVariantParamProps(node.params?.[0]);
      if (count >= 4) {
        reportExplosion(context, node, name, count);
      }
    },
    VariableDeclarator: (node: Node) => {
      const name = getNodeIdentifierName(node.id);
      if (
        !name ||
        !SHELL_COMPONENT_NAME_RE.test(name) ||
        !node.init ||
        (node.init.type !== "ArrowFunctionExpression" && node.init.type !== "FunctionExpression")
      ) {
        return;
      }

      const count = countVariantParamProps(node.init.params?.[0]);
      if (count >= 4) {
        reportExplosion(context, node, name, count);
      }
    },
  }),
};
