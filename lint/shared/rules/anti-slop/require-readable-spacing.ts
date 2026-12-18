import type { Comment, CreateOnceRule, ESTree, SourceCode, Token } from "@oxlint/plugins";
import { unparen, unwrapType } from "./syntax.ts";

type Statement = ESTree.Statement | ESTree.Directive;

const leadingBoundary = new Set<Statement["type"]>([
  "ClassDeclaration",
  "DoWhileStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "FunctionDeclaration",
  "IfStatement",
  "ReturnStatement",
  "SwitchStatement",
  "TryStatement",
  "TSEnumDeclaration",
  "TSInterfaceDeclaration",
  "TSModuleDeclaration",
  "TSTypeAliasDeclaration",
  "WhileStatement",
  "WithStatement",
]);

function multiLineVariable(node: Statement): boolean {
  return node.type === "VariableDeclaration" && node.loc.start.line !== node.loc.end.line;
}

function trailingStatement(node: Statement): Statement | undefined {
  switch (node.type) {
    case "DoWhileStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "ForStatement":
    case "LabeledStatement":
    case "WhileStatement":
    case "WithStatement":
      return node.body;
    case "IfStatement":
      return node.alternate ?? node.consequent;
    default:
      return undefined;
  }
}

function endsGroup(statement: Statement): boolean {
  let node = statement;
  for (let tail = trailingStatement(node); tail; tail = trailingStatement(node)) {
    node = tail;
  }
  if (node.type === "VariableDeclaration") {
    return (
      multiLineVariable(node) ||
      node.declarations.some(({ init }) => {
        const value = init && unparen(init);
        return (
          value?.type === "FunctionExpression" ||
          (value?.type === "ArrowFunctionExpression" && value.body.type === "BlockStatement")
        );
      })
    );
  }
  return (
    node.type !== "ReturnStatement" &&
    (node.type === "BlockStatement" || leadingBoundary.has(node.type))
  );
}

function startsFromZod(root: ESTree.Expression, namespace: string): boolean {
  let node = unparen(root);
  while (node.type === "CallExpression" || node.type === "MemberExpression") {
    node = unparen(node.type === "CallExpression" ? node.callee : node.object);
  }
  return node.type === "Identifier" && node.name === namespace;
}

function isSchemaTypePair(previous: ESTree.Node, next: ESTree.Node): boolean {
  const schema = previous.type === "ExportNamedDeclaration" ? previous.declaration : previous;
  const alias = next.type === "ExportNamedDeclaration" ? next.declaration : next;
  if (
    schema?.type !== "VariableDeclaration" ||
    schema.kind !== "const" ||
    schema.declarations.length !== 1 ||
    alias?.type !== "TSTypeAliasDeclaration"
  ) {
    return false;
  }
  const { id, init } = schema.declarations[0];
  const type = unwrapType(alias.typeAnnotation);
  if (id.type !== "Identifier" || !init || type.type !== "TSTypeReference") {
    return false;
  }
  const { typeName, typeArguments } = type;
  if (
    typeName.type !== "TSQualifiedName" ||
    typeName.left.type !== "Identifier" ||
    typeName.left.name !== "z" ||
    !["infer", "input", "output"].includes(typeName.right.name)
  ) {
    return false;
  }
  const arg = typeArguments?.params[0];
  const query = arg && unwrapType(arg);
  return (
    query?.type === "TSTypeQuery" &&
    query.exprName.type === "Identifier" &&
    query.exprName.name === id.name &&
    startsFromZod(init, typeName.left.name)
  );
}

function insertionPoint(
  source: SourceCode,
  previous: ESTree.Node,
  next: ESTree.Node,
): number | undefined {
  const last = source.getLastToken(previous);
  const right = source.getFirstToken(next);
  if (!last || !right) {
    return undefined;
  }
  let left: Token | Comment = last;
  let position = left.end;
  for (const token of [...source.getTokensBetween(left, right, { includeComments: true }), right]) {
    if (token.loc.start.line - left.loc.end.line > 1) {
      return undefined;
    }
    if (token !== right && token.loc.start.line === left.loc.end.line && left.end === position) {
      position = token.end;
    }
    left = token;
  }
  return position;
}

export const requireReadableSpacingRule: CreateOnceRule = {
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: {
      description: "Require readable spacing between declarations and logical statement groups.",
    },
    messages: {
      unexpectedBlankLine: "Unexpected blank line before this statement.",
      expectedBlankLine: "Expected blank line before this statement.",
    },
    schema: [],
  },
  createOnce(context) {
    let newline: string;
    const check = (previous: ESTree.Node, next: ESTree.Node): void => {
      if (isSchemaTypePair(previous, next)) {
        return;
      }
      if (
        next.loc.start.line - previous.loc.end.line > 1 &&
        !context.sourceCode.commentsExistBetween(previous, next)
      ) {
        return;
      }
      const source = context.sourceCode;
      const position = insertionPoint(source, previous, next);
      if (position === undefined) {
        return;
      }
      const following = source.text.slice(position, next.start);
      const existingBreak = /^[ \t]*(?:\r\n|\n)/u.exec(following);
      const offset = position + (existingBreak?.[0].length ?? 0);
      context.report({
        node: next,
        messageId: "expectedBlankLine",
        fix: (fixer) =>
          fixer.insertTextAfterRange([offset, offset], existingBreak ? newline : newline + newline),
      });
    };
    const body = (statements: readonly Statement[], topLevel = false): void => {
      for (let index = 1; index < statements.length; index += 1) {
        const previous = statements[index - 1];
        const next = statements[index];
        if (topLevel) {
          if (previous.type !== "ImportDeclaration" || next.type !== "ImportDeclaration") {
            check(previous, next);
          }
        } else if (
          leadingBoundary.has(next.type) ||
          multiLineVariable(next) ||
          endsGroup(previous)
        ) {
          check(previous, next);
        }
      }
    };
    return {
      before() {
        newline = context.sourceCode.text.includes("\r\n") ? "\r\n" : "\n";
      },
      Program: (node) => body(node.body, true),
      BlockStatement: (node) => body(node.body),
      StaticBlock: (node) => body(node.body),
      SwitchCase: (node) => body(node.consequent),
      SwitchStatement(node) {
        for (let index = 1; index < node.cases.length; index += 1) {
          const previous = node.cases[index - 1];
          if (previous.consequent.at(-1)?.type === "BlockStatement") {
            check(previous, node.cases[index]);
          }
        }
      },
    };
  },
};
