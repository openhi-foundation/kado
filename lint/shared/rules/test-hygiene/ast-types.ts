export type AstNode = {
  type: string;
  start: number;
  end: number;
  name?: string;
  value?: unknown;
  computed?: boolean;
  operator?: string;
  object?: AstNode;
  property?: AstNode;
  callee?: AstNode;
  arguments?: AstNode[];
  argument?: AstNode;
  expression?: AstNode;
  expressions?: AstNode[];
  quasis?: Array<{ value?: { raw?: string; cooked?: string } }>;
  elements?: Array<AstNode | null>;
  properties?: AstNode[];
  key?: AstNode;
  parent?: AstNode | null;
};

export type RuleContext = {
  filename?: string;
  report: (descriptor: { node: AstNode; messageId: string; data?: Record<string, string> }) => void;
};

const WRAPPER_TYPES = new Set([
  "ParenthesizedExpression",
  "TSNonNullExpression",
  "ChainExpression",
]);

export function unwrapParens(node: AstNode | undefined | null): AstNode | undefined {
  let curr = node ?? undefined;
  while (curr && WRAPPER_TYPES.has(curr.type)) {
    curr = curr.expression;
  }
  return curr;
}

export function getPropName(node: AstNode | undefined | null): string | null {
  if (!node) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

export function getStaticString(node: AstNode | undefined | null): string | null {
  const unwrapped = unwrapParens(node);
  if (!unwrapped) {
    return null;
  }
  if (unwrapped.type === "Literal" && typeof unwrapped.value === "string") {
    return unwrapped.value;
  }
  if (unwrapped.type === "TemplateLiteral" && (unwrapped.expressions?.length ?? 0) === 0) {
    return unwrapped.quasis?.[0]?.value?.cooked ?? unwrapped.quasis?.[0]?.value?.raw ?? null;
  }
  return null;
}

export function isExpectCall(node: AstNode | undefined | null): boolean {
  const unwrapped = unwrapParens(node);
  return Boolean(
    unwrapped &&
    unwrapped.type === "CallExpression" &&
    unwrapped.callee?.type === "Identifier" &&
    unwrapped.callee.name === "expect",
  );
}

export function unwrapExpectChain(node: AstNode | undefined | null): AstNode | undefined {
  const unwrapped = unwrapParens(node);
  if (
    unwrapped &&
    unwrapped.type === "MemberExpression" &&
    !unwrapped.computed &&
    getPropName(unwrapped.property) === "not"
  ) {
    return unwrapParens(unwrapped.object);
  }
  return unwrapped;
}
