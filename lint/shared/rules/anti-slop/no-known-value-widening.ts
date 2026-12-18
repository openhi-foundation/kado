import type { Context, CreateOnceRule, ESTree, SourceCode } from "@oxlint/plugins";
import { assertion, binding, localType, unparen, unwrapType } from "./syntax.ts";

const transparentUtilities = new Set(["Partial", "Readonly", "Required"]);
const broadKeys = new Set(["TSStringKeyword", "TSNumberKeyword", "TSSymbolKeyword"]);

function isOpenKey(root: ESTree.TSType): boolean {
  const pending = [root];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const node = unwrapType(next);
    if (
      broadKeys.has(node.type) ||
      (node.type === "TSTypeReference" &&
        node.typeName.type === "Identifier" &&
        node.typeName.name === "PropertyKey")
    ) {
      return true;
    }
    if (node.type === "TSUnionType") {
      pending.push(...node.types);
    }
  }
  return false;
}

function retainsDictionaryValues(root: ESTree.TSType | undefined): boolean {
  let value = root;
  while (value) {
    const node = unwrapType(value);
    if (node.type !== "TSTypeReference" || node.typeName.type !== "Identifier") {
      return !["TSAnyKeyword", "TSObjectKeyword", "TSUnknownKeyword"].includes(node.type);
    }
    const { name } = node.typeName;
    if (!transparentUtilities.has(name) && name !== "Record") {
      return true;
    }
    value = node.typeArguments?.params[name === "Record" ? 1 : 0];
  }
  return false;
}

function targetKind(
  source: SourceCode,
  root: ESTree.TSType | undefined,
  value: ESTree.Expression,
): string | undefined {
  const seen = new Set<ESTree.TSType>();
  let type = root;
  let named = false;
  while (type && !seen.has(type)) {
    seen.add(type);
    const node = unwrapType(type);
    if (node.type === "TSUnknownKeyword") {
      return "unknown";
    }
    if (node.type === "TSObjectKeyword") {
      return "object";
    }
    if (node.type === "TSTypeLiteral") {
      if (node.members.some((member) => member.type === "TSIndexSignature")) {
        return "open dictionary";
      }
      return !named && node.members.length > 0 ? "anonymous object" : undefined;
    }
    if (node.type !== "TSTypeReference" || node.typeName.type !== "Identifier") {
      return undefined;
    }
    const name = node.typeName.name;
    const key = node.typeArguments?.params[0];
    if (name === "Record" && key && isOpenKey(key)) {
      return retainsDictionaryValues(node.typeArguments?.params[1]) && isLookupTable(source, value)
        ? undefined
        : "open dictionary";
    }
    if (transparentUtilities.has(name)) {
      type = key;
    } else {
      named = true;
      type = localType(node);
    }
  }
  return undefined;
}

const evidenceTypes = new Set<ESTree.Expression["type"]>([
  "ArrayExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "FunctionExpression",
  "Literal",
  "NewExpression",
  "ObjectExpression",
  "TemplateLiteral",
  "UnaryExpression",
]);

function established(source: SourceCode, root: ESTree.Expression): ESTree.Expression | undefined {
  const seen = new Set<ESTree.Expression>();
  let value = root;
  while (!seen.has(value)) {
    seen.add(value);
    const node = unparen(value);
    if (
      assertion(node) ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression"
    ) {
      value = node.expression;
      continue;
    }
    if (node.type !== "Identifier") {
      return evidenceTypes.has(node.type) ? node : undefined;
    }
    const def = binding(source.getScope(node), node.name)?.defs[0]?.node;
    if (def?.type !== "VariableDeclarator" || def.id.type !== "Identifier" || !def.init) {
      return undefined;
    }
    value = def.init;
  }
  return undefined;
}

function isStaticKey(source: SourceCode, root: ESTree.Expression): boolean {
  let key = unparen(root);
  if (key.type === "Identifier") {
    const declaration = binding(source.getScope(key), key.name)?.defs[0]?.node;
    if (
      declaration?.type === "VariableDeclarator" &&
      declaration.init &&
      declaration.parent.type === "VariableDeclaration" &&
      declaration.parent.kind === "const"
    ) {
      key = unparen(declaration.init);
    }
  }
  return key.type === "Literal" || (key.type === "TemplateLiteral" && !key.expressions.length);
}

function isRuntimeLookup(source: SourceCode, reference: ESTree.Node): boolean {
  const lookup = reference.parent;
  if (lookup?.type !== "MemberExpression" || lookup.object !== reference || !lookup.computed) {
    return false;
  }
  if (isStaticKey(source, lookup.property)) {
    return false;
  }
  const use = lookup.parent;
  return (
    !(use?.type === "AssignmentExpression" && use.left === lookup && use.operator === "=") &&
    !(use?.type === "UnaryExpression" && use.operator === "delete")
  );
}

function isLookupTable(source: SourceCode, value: ESTree.Expression): boolean {
  const declaration = value.parent;
  return (
    declaration.type === "VariableDeclarator" &&
    declaration.init === value &&
    declaration.parent.type === "VariableDeclaration" &&
    declaration.parent.kind === "const" &&
    value.type === "ObjectExpression" &&
    value.properties.every((property) => property.type === "Property" && !property.computed) &&
    source
      .getDeclaredVariables(declaration)
      .some((variable) =>
        variable.references.some(({ identifier }) => isRuntimeLookup(source, identifier)),
      )
  );
}

type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

function returnSubject(node: FunctionNode): string {
  const parent = node.parent;
  let id: ESTree.Node | null = node.id;
  if (!id && parent.type === "VariableDeclarator") {
    id = parent.id;
  }
  if (!id && (parent.type === "MethodDefinition" || parent.type === "Property")) {
    id = parent.key;
  }
  return id?.type === "Identifier" ? `return value of \`${id.name}\`` : "return value";
}

function check(
  context: Context,
  type: ESTree.TSType | undefined,
  value: ESTree.Expression,
  subject: string,
  node: ESTree.Node = value,
): void {
  const target = targetKind(context.sourceCode, type, value);
  const evidence = target ? established(context.sourceCode, value) : undefined;
  if (
    target &&
    evidence &&
    !(
      target === "open dictionary" &&
      evidence.type === "ObjectExpression" &&
      evidence.properties.length === 0
    )
  ) {
    context.report({ node, messageId: "widening", data: { target, subject } });
  }
}

export const noKnownValueWideningRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow syntactically established values from flowing into explicitly broad or anonymous target types that discard useful evidence.",
    },
    messages: {
      widening:
        "The explicit {{target}} type on {{subject}} discards known type evidence. Keep inference, validate with `satisfies`, or use a named owner contract.",
    },
  },
  createOnce: (context) => ({
    VariableDeclarator({ id, init }) {
      if (id.type === "Identifier" && init) {
        check(context, id.typeAnnotation?.typeAnnotation, init, `binding \`${id.name}\``);
      }
    },
    AssignmentExpression({ operator, left, right }) {
      if (operator === "=" && left.type === "Identifier") {
        const def = binding(context.sourceCode.getScope(left), left.name)?.defs[0]?.node;
        if (def?.type === "VariableDeclarator" && def.id.type === "Identifier") {
          check(context, def.id.typeAnnotation?.typeAnnotation, right, `binding \`${left.name}\``);
        }
      }
    },
    PropertyDefinition({ key, computed, typeAnnotation, value }) {
      if (!computed && key.type === "Identifier" && value) {
        check(context, typeAnnotation?.typeAnnotation, value, `property \`${key.name}\``);
      }
    },
    ArrowFunctionExpression(node) {
      if (node.body.type !== "BlockStatement") {
        check(context, node.returnType?.typeAnnotation, node.body, returnSubject(node));
      }
    },
    ReturnStatement({ argument, parent }) {
      if (!argument) {
        return;
      }
      for (let node: ESTree.Node | null = parent; node; node = node.parent) {
        if (
          node.type === "ArrowFunctionExpression" ||
          node.type === "FunctionDeclaration" ||
          node.type === "FunctionExpression"
        ) {
          check(context, node.returnType?.typeAnnotation, argument, returnSubject(node));
          return;
        }
      }
    },
    "TSAsExpression, TSTypeAssertion"(node) {
      if (!assertion(node)) {
        return;
      }
      let parent = node.parent;
      while (parent.type === "ParenthesizedExpression") {
        parent = parent.parent;
      }
      if (!assertion(parent)) {
        check(context, node.typeAnnotation, node.expression, "assertion", node);
      }
    },
  }),
};
