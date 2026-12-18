import type { ESTree, Scope, SourceCode } from "@oxlint/plugins";

export function unparen(root: ESTree.Expression): ESTree.Expression {
  let node = root;
  while (node.type === "ParenthesizedExpression") {
    node = node.expression;
  }
  return node;
}

export function unwrapType(root: ESTree.TSType): ESTree.TSType {
  let type = root;
  while (type.type === "TSParenthesizedType") {
    type = type.typeAnnotation;
  }
  return type;
}

export function memberName(member: ESTree.MemberExpression): string | undefined {
  if (!member.computed && member.property.type === "Identifier") {
    return member.property.name;
  }
  if (member.computed && member.property.type === "Literal") {
    return typeof member.property.value === "string" ? member.property.value : undefined;
  }
  return undefined;
}

export function binding(start: Scope | null, name: string) {
  for (let scope = start; scope; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable?.defs.length) {
      return variable;
    }
  }
  return undefined;
}

export function isIntrinsicMember(
  source: SourceCode,
  node: ESTree.MemberExpression,
  name: string,
): boolean {
  const object = unparen(node.object);
  return (
    object.type === "Identifier" && object.name === name && !binding(source.getScope(object), name)
  );
}

export function localType(reference: ESTree.TSTypeReference): ESTree.TSType | undefined {
  if (reference.typeName.type !== "Identifier" || reference.typeArguments?.params.length) {
    return undefined;
  }
  const { name } = reference.typeName;
  for (let node: ESTree.Node | null = reference.parent; node; node = node.parent) {
    if (
      node.type !== "Program" &&
      node.type !== "BlockStatement" &&
      node.type !== "TSModuleBlock"
    ) {
      continue;
    }
    for (const statement of node.body) {
      const declaration =
        statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (
        declaration?.type === "TSTypeAliasDeclaration" &&
        declaration.id.name === name &&
        !declaration.typeParameters?.params.length
      ) {
        return declaration.typeAnnotation;
      }
    }
  }
  return undefined;
}

export function assertion(
  node: ESTree.Node,
): node is ESTree.TSAsExpression | ESTree.TSTypeAssertion {
  return node.type === "TSAsExpression" || node.type === "TSTypeAssertion";
}
