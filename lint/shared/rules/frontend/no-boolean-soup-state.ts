import { isIdentifier } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const RELATED_STATUS_REGEX =
  /(?:loading|fetching|pending|submitting|saving|updating|creating|deleting|error|failed|success|ready|done|complete|disabled|idle|empty|awaiting)/i;

const BOOL_PROP_NAME_RE = /^(?:is|has)[A-Z]/;

const EXCLUSIVE_MODE_RE =
  /^is(?:Viewing|Editing|Reviewing|Creating|Previewing|Comparing|Inspecting|Selecting|Cloning|Importing|Exporting)$/;

const INDEPENDENT_COEXISTENCE_BOOLS = new Set([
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
  "disabled",
]);

const isBooleanLiteral = (node: Node | undefined): boolean =>
  Boolean(
    node &&
    (node.type === "Literal" || node.type === "BooleanLiteral") &&
    (node.value === true || node.value === false),
  );

const isBooleanUseState = (decl: Node): boolean => {
  if (decl.type !== "VariableDeclarator" || !decl.init || decl.init.type !== "CallExpression") {
    return false;
  }

  const callee = decl.init.callee;
  const isUseState =
    isIdentifier(callee, "useState") ||
    (callee?.type === "MemberExpression" &&
      isIdentifier(callee.object, "React") &&
      isIdentifier(callee.property, "useState"));

  return isUseState && isBooleanLiteral(decl.init.arguments?.[0]);
};

const getStateVarName = (decl: Node): string => {
  if (decl.id?.type === "ArrayPattern" && Array.isArray(decl.id.elements)) {
    const first = decl.id.elements[0];
    if (first?.type === "Identifier" && typeof first.name === "string") {
      return first.name;
    }
  } else if (decl.id?.type === "Identifier" && typeof decl.id.name === "string") {
    return decl.id.name;
  }

  return "";
};

const extractBooleanDecls = (statements: Node[]) => {
  const results: Array<{ decl: Node; name: string; isRelated: boolean; isMode: boolean }> = [];

  for (const stmt of statements) {
    if (stmt.type !== "VariableDeclaration" || !Array.isArray(stmt.declarations)) {
      continue;
    }

    for (const decl of stmt.declarations) {
      if (!isBooleanUseState(decl)) {
        continue;
      }

      const name = getStateVarName(decl);
      if (INDEPENDENT_COEXISTENCE_BOOLS.has(name)) {
        continue;
      }

      results.push({
        decl,
        name,
        isRelated: RELATED_STATUS_REGEX.test(name),
        isMode: EXCLUSIVE_MODE_RE.test(name),
      });
    }
  }

  return results;
};

const getBooleanPropName = (member: Node): string | undefined => {
  if (member.type !== "TSPropertySignature" || member.key?.type !== "Identifier") {
    return undefined;
  }

  const keyName = typeof member.key.name === "string" ? member.key.name : "";
  if (!BOOL_PROP_NAME_RE.test(keyName) || INDEPENDENT_COEXISTENCE_BOOLS.has(keyName)) {
    return undefined;
  }

  return member.typeAnnotation?.typeAnnotation?.type === "TSBooleanKeyword" ? keyName : undefined;
};

const checkTypeMembers = (context: Context, node: Node, members: Node[] | undefined): void => {
  if (!Array.isArray(members)) {
    return;
  }

  const boolProps: string[] = [];

  for (const member of members) {
    const propName = getBooleanPropName(member);
    if (propName) {
      boolProps.push(propName);
    }
  }

  const modeCount = boolProps.filter((prop) => EXCLUSIVE_MODE_RE.test(prop)).length;

  if (modeCount >= 2) {
    context.report({
      node,
      message: `Mutually exclusive mode boolean props detected (${modeCount} is<Verb>ing flags). Replace with a single discriminated mode union.`,
    });
    return;
  }

  if (boolProps.length >= 3) {
    context.report({
      node,
      message: `Boolean prop soup detected (${boolProps.length} is*/has* boolean properties). Consolidate into a discriminated union or mode prop.`,
    });
  }
};

export const noBooleanSoupState = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow >=3 boolean useState hooks (>=2 status-related), >=2 exclusive mode booleans, or >=3 is*/has* boolean props.",
    },
  },
  createOnce: (context: Context) => ({
    BlockStatement: (node: Node) => {
      const statements = Array.isArray(node.body) ? node.body : [];
      const decls = extractBooleanDecls(statements);
      const modeDecls = decls.filter((b) => b.isMode);

      if (modeDecls.length >= 2) {
        const target = modeDecls[1]?.decl ?? modeDecls[0]?.decl;
        if (target) {
          context.report({
            node: target,
            message: `Mutually exclusive mode boolean state detected (${modeDecls.length} is<Verb>ing flags). Consolidate into a single discriminated mode union.`,
          });
        }
        return;
      }

      const relatedCount = decls.filter((b) => b.isRelated).length;

      if (decls.length >= 3 && relatedCount >= 2) {
        const target = decls[2]?.decl ?? decls[0]?.decl;
        if (target) {
          context.report({
            node: target,
            message: `Boolean soup detected: ${decls.length} boolean state hooks (${relatedCount} related status flags). Consolidate into a discriminated union status.`,
          });
        }
      }
    },
    TSInterfaceDeclaration: (node: Node) => {
      const bodyNode = Array.isArray(node.body) ? undefined : node.body;
      const members = Array.isArray(bodyNode?.body) ? bodyNode.body : undefined;
      checkTypeMembers(context, node, members);
    },
    TSTypeLiteral: (node: Node) => checkTypeMembers(context, node, node.members),
  }),
};
