import type { ESTree, SourceCode } from "@oxlint/plugins";
import { assertion, binding, unparen, unwrapType } from "./syntax.ts";

type Widening = "top" | "object" | "dictionary";

const STRUCTURAL_TYPES = new Set<ESTree.TSType["type"]>([
  "TSArrayType",
  "TSTupleType",
  "TSFunctionType",
  "TSConstructorType",
  "TSMappedType",
]);

const KNOWN_VALUES = new Set<ESTree.Expression["type"]>([
  "ArrayExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "FunctionExpression",
  "Literal",
  "NewExpression",
  "ObjectExpression",
  "TemplateLiteral",
]);

export function runtimeFrame(start: ESTree.Node): ESTree.Node {
  let node = start;
  while (node.parent) {
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return node;
    }
    node = node.parent;
  }
  return node;
}

function opaque(type: ESTree.TSType): boolean {
  const { type: kind } = unwrapType(type);
  return kind === "TSUnknownKeyword" || kind === "TSAnyKeyword";
}

function openKey(root: ESTree.TSType): boolean {
  const pending = [root];
  for (let item = pending.pop(); item; item = pending.pop()) {
    const key = unwrapType(item);
    if (key.type === "TSUnionType") {
      for (const member of key.types) {
        pending.push(member);
      }
    } else if (
      key.type !== "TSStringKeyword" &&
      key.type !== "TSNumberKeyword" &&
      key.type !== "TSSymbolKeyword" &&
      !(
        key.type === "TSTypeReference" &&
        key.typeName.type === "Identifier" &&
        key.typeName.name === "PropertyKey"
      )
    ) {
      return false;
    }
  }
  return true;
}

function isDictionary(root: ESTree.TSType): boolean {
  let type = unwrapType(root);
  while (type.type === "TSTypeReference" && type.typeName.type === "Identifier") {
    const params = type.typeArguments?.params;
    if (type.typeName.name === "Record" && params?.length === 2) {
      return openKey(params[0]) && opaque(params[1]);
    }
    if (type.typeName.name !== "Readonly" || params?.length !== 1) {
      return false;
    }
    type = unwrapType(params[0]);
  }
  if (type.type !== "TSTypeLiteral" || type.members.length !== 1) {
    return false;
  }
  const member = type.members[0];
  return (
    member.type === "TSIndexSignature" &&
    member.parameters.length === 1 &&
    openKey(member.parameters[0].typeAnnotation.typeAnnotation) &&
    opaque(member.typeAnnotation.typeAnnotation)
  );
}

function widening(type: ESTree.TSType | undefined): Widening | undefined {
  if (!type) {
    return undefined;
  }
  if (opaque(type)) {
    return "top";
  }
  if (unwrapType(type).type === "TSObjectKeyword") {
    return "object";
  }
  return isDictionary(type) ? "dictionary" : undefined;
}

function structuralTarget(root: ESTree.TSType): boolean {
  const pending = [root];
  let structural = false;
  for (let item = pending.pop(); item; item = pending.pop()) {
    const type = unwrapType(item);
    if (type.type === "TSIntersectionType") {
      for (const member of type.types) {
        pending.push(member);
      }
    } else if (type.type === "TSTypeOperator" && type.operator === "readonly") {
      pending.push(type.typeAnnotation);
    } else if (
      STRUCTURAL_TYPES.has(type.type) ||
      (type.type === "TSTypeLiteral" && type.members.length > 0 && !isDictionary(type))
    ) {
      structural = true;
    } else if (type.type !== "TSObjectKeyword") {
      return false;
    }
  }
  return structural;
}

function isNarrower(from: Widening, target: ESTree.TSType): boolean {
  if (widening(target)) {
    return false;
  }
  if (from === "top") {
    return true;
  }
  if (from === "object") {
    return structuralTarget(target);
  }
  const type = unwrapType(target);
  return (
    type.type === "TSTypeLiteral" &&
    type.members.some((member) => member.type !== "TSIndexSignature")
  );
}

function writtenType(node: ESTree.Expression): ESTree.TSType | undefined {
  return assertion(node) ? node.typeAnnotation : undefined;
}

function hasEvidence(source: SourceCode, frame: ESTree.Node, root: ESTree.Expression): boolean {
  const seen = new Set<ESTree.VariableDeclarator>();
  let expression = unparen(root);
  while (true) {
    if (assertion(expression)) {
      if (!widening(expression.typeAnnotation)) {
        return true;
      }
      expression = unparen(expression.expression);
      continue;
    }
    if (expression.type !== "Identifier") {
      return KNOWN_VALUES.has(expression.type);
    }
    const definition = binding(source.getScope(expression), expression.name)?.defs[0];
    if (definition?.name.type !== "Identifier" || runtimeFrame(definition.name) !== frame) {
      return false;
    }
    const annotation = definition.name.typeAnnotation?.typeAnnotation;
    if (annotation) {
      return !widening(annotation);
    }
    const declaration = definition.node;
    if (
      declaration.type !== "VariableDeclarator" ||
      declaration.parent.type !== "VariableDeclaration" ||
      declaration.parent.kind !== "const" ||
      !declaration.init ||
      seen.has(declaration)
    ) {
      return false;
    }
    seen.add(declaration);
    expression = unparen(declaration.init);
    // A referenced binding exposes its asserted type, not its pre-assertion value.
    const asserted = writtenType(expression);
    if (asserted) {
      return !widening(asserted);
    }
  }
}

export function restoresEvidence(
  source: SourceCode,
  frame: ESTree.Node,
  id: ESTree.BindingIdentifier,
  initializer: ESTree.Expression,
  target: ESTree.TSType,
): boolean {
  const init = unparen(initializer);
  const from = widening(id.typeAnnotation?.typeAnnotation) ?? widening(writtenType(init));
  return from !== undefined && isNarrower(from, target) && hasEvidence(source, frame, init);
}
