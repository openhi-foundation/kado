export type Node = {
  type: string;
  name?: string | { name: string };
  value?: unknown;
  raw?: string;
  callee?: Node;
  argument?: Node | null;
  arguments?: Node[];
  attributes?: Node[];
  expression?: Node;
  test?: Node;
  consequent?: Node | Node[];
  alternate?: Node | null;
  operator?: string;
  left?: Node;
  right?: Node;
  expressions?: Node[];
  quasis?: Node[];
  declarations?: Node[];
  init?: Node;
  body?: Node | Node[];
  parent?: Node | null;
  id?: Node & { elements?: (Node | null)[] };
  elements?: (Node | null)[];
  properties?: Node[];
  object?: Node;
  property?: Node;
  computed?: boolean;
  source?: { value?: string };
  members?: Node[];
  key?: Node;
  typeAnnotation?: Node;
  specifiers?: Node[];
  imported?: Node;
  local?: Node;
  params?: Node[];
  returnType?: Node;
  openingElement?: Node;
  children?: Node[];
  optional?: boolean;
  loc?: { start: { line: number }; end: { line: number } };
};

export type Context = {
  filename?: string;
  options?: readonly unknown[];
  sourceCode?: { text?: string; getLines?: () => string[] };
  report: (d: { node: Node; message: string }) => void;
};

export const isIdentifier = (node: Node | undefined | null, name: string): boolean =>
  Boolean(node && node.type === "Identifier" && node.name === name);

export const getNodeIdentifierName = (node: Node | undefined | null): string | undefined => {
  if (!node) {
    return undefined;
  }

  if (typeof node.name === "string") {
    return node.name;
  }

  if (typeof node.name === "object" && node.name !== null && typeof node.name.name === "string") {
    return node.name.name;
  }

  return undefined;
};

export const unwrapParens = (node: Node | undefined | null): Node | undefined => {
  let curr = node ?? undefined;

  while (curr && curr.type === "ParenthesizedExpression") {
    curr = curr.expression;
  }

  return curr;
};

export const getJsxAttrName = (node: Node): string | undefined => getNodeIdentifierName(node);

const isInsideJsxAncestor = (node: Node): boolean => {
  let curr = node.parent ?? undefined;

  while (curr) {
    if (
      curr.type === "JSXExpressionContainer" ||
      curr.type === "JSXElement" ||
      curr.type === "JSXFragment" ||
      curr.type === "JSXAttribute"
    ) {
      return true;
    }

    if (
      curr.type === "FunctionDeclaration" ||
      curr.type === "FunctionExpression" ||
      curr.type === "ArrowFunctionExpression" ||
      curr.type === "Program"
    ) {
      break;
    }

    curr = curr.parent ?? undefined;
  }

  return false;
};

export const containsJsxBranch = (raw: Node | undefined): boolean => {
  const node = unwrapParens(raw);

  if (!node) {
    return false;
  }

  if (node.type === "JSXElement" || node.type === "JSXFragment") {
    return true;
  }

  if (node.type === "ConditionalExpression") {
    const consequent = Array.isArray(node.consequent) ? undefined : node.consequent;
    return containsJsxBranch(consequent) || containsJsxBranch(node.alternate ?? undefined);
  }

  return false;
};

export const isInsideOrContainsJsx = (node: Node): boolean =>
  isInsideJsxAncestor(node) || containsJsxBranch(node);
