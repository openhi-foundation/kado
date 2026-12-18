import type { AstNode, RuleContext, Scope, ScopeVariable } from "./ast-types.ts";
import { unwrapParens } from "./mimicry-helpers.ts";

const RUNTIME_FN_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);
const EQUALITY_OPS = new Set(["===", "!==", "==", "!="]);
const NULLISH_TYPES = new Set(["TSUndefinedKeyword", "TSNullKeyword", "TSVoidKeyword"]);
const PRIMITIVE_KEYWORD_TYPES = new Set([
  "TSStringKeyword",
  "TSNumberKeyword",
  "TSBooleanKeyword",
  "TSSymbolKeyword",
  "TSBigIntKeyword",
]);
const ALLOWED_UNION_TYPEOF_TAGS = new Set([
  "string",
  "number",
  "boolean",
  "symbol",
  "bigint",
  "function",
]);

function isInsideTypeGuard(node: AstNode): boolean {
  let curr = node.parent;
  while (curr && curr.type !== "Program") {
    if (RUNTIME_FN_TYPES.has(curr.type)) {
      return curr.returnType?.typeAnnotation?.type === "TSTypePredicate";
    }

    curr = curr.parent;
  }

  return false;
}

function getComparedStringLiteral(node: AstNode): string | undefined {
  const parent = node.parent;
  if (
    !parent ||
    parent.type !== "BinaryExpression" ||
    !parent.operator ||
    !EQUALITY_OPS.has(parent.operator)
  ) {
    return undefined;
  }

  const other = unwrapParens(parent.left === node ? parent.right : parent.left);
  return other?.type === "Literal" && typeof other.value === "string" ? other.value : undefined;
}

function resolveVariable(context: RuleContext, identifier: AstNode): ScopeVariable | undefined {
  if (typeof identifier.name !== "string") {
    return undefined;
  }

  let scope: Scope | null = context.sourceCode.getScope(identifier);
  while (scope !== null) {
    const found = scope.set.get(identifier.name);
    if (found && found.defs.length > 0) {
      return found;
    }

    scope = scope.upper;
  }

  return undefined;
}

function getDeclaredTypeAnnotation(variable: ScopeVariable): AstNode | undefined {
  for (const def of variable.defs) {
    const direct = def.name?.typeAnnotation?.typeAnnotation;
    if (direct) {
      return direct;
    }

    const fromId = def.node.id?.typeAnnotation?.typeAnnotation;
    if (fromId) {
      return fromId;
    }
  }

  return undefined;
}

function unwrapTypeAlias(
  node: AstNode | undefined,
  aliases: ReadonlyMap<string, AstNode>,
): AstNode | undefined {
  let curr = node;
  for (let depth = 0; depth < 4 && curr; depth++) {
    if (curr.type === "TSParenthesizedType") {
      curr = curr.typeAnnotation ?? undefined;
      continue;
    }

    if (
      curr.type === "TSTypeReference" &&
      curr.typeName?.type === "Identifier" &&
      typeof curr.typeName.name === "string"
    ) {
      const resolved = aliases.get(curr.typeName.name);
      if (!resolved) {
        return curr;
      }

      curr = resolved;
      continue;
    }

    return curr;
  }

  return curr;
}

function matchesTypeofTag(member: AstNode, tag: string): boolean {
  if (tag === "string") {
    return (
      member.type === "TSStringKeyword" ||
      member.type === "TSTemplateLiteralType" ||
      (member.type === "TSLiteralType" && typeof member.literal?.value === "string")
    );
  }

  if (tag === "number") {
    return (
      member.type === "TSNumberKeyword" ||
      (member.type === "TSLiteralType" && typeof member.literal?.value === "number")
    );
  }

  if (tag === "boolean") {
    return (
      member.type === "TSBooleanKeyword" ||
      (member.type === "TSLiteralType" && typeof member.literal?.value === "boolean")
    );
  }

  if (tag === "symbol") {
    return member.type === "TSSymbolKeyword";
  }

  if (tag === "bigint") {
    return member.type === "TSBigIntKeyword";
  }

  return tag === "function" && member.type === "TSFunctionType";
}

function isPrimitiveBranch(member: AstNode): boolean {
  return (
    PRIMITIVE_KEYWORD_TYPES.has(member.type) ||
    member.type === "TSLiteralType" ||
    member.type === "TSTemplateLiteralType"
  );
}

function isNarrowTypedUnionCheck(
  node: AstNode,
  tag: string,
  context: RuleContext,
  aliases: ReadonlyMap<string, AstNode>,
): boolean {
  if (!ALLOWED_UNION_TYPEOF_TAGS.has(tag)) {
    return false;
  }

  const arg = unwrapParens(node.argument);
  if (!arg || arg.type !== "Identifier") {
    return false;
  }

  const variable = resolveVariable(context, arg);
  if (!variable) {
    return false;
  }

  const resolvedType = unwrapTypeAlias(getDeclaredTypeAnnotation(variable), aliases);
  if (!resolvedType || resolvedType.type !== "TSUnionType") {
    return false;
  }

  const members = resolvedType.types ?? [];
  let nonNullishCount = 0;
  let primitiveCount = 0;
  let hasTagMatch = false;

  for (const rawMember of members) {
    const member = unwrapTypeAlias(rawMember, aliases);
    if (!member || member.type === "TSUnknownKeyword" || member.type === "TSAnyKeyword") {
      return false;
    }

    if (NULLISH_TYPES.has(member.type)) {
      continue;
    }

    nonNullishCount++;
    if (isPrimitiveBranch(member)) {
      primitiveCount++;
    }

    if (matchesTypeofTag(member, tag)) {
      hasTagMatch = true;
    }
  }

  return hasTagMatch && members.length >= 2 && nonNullishCount <= 4 && primitiveCount <= 2;
}

function collectTopLevelTypeAliases(programNode: AstNode, aliases: Map<string, AstNode>): void {
  const stmts = Array.isArray(programNode.body) ? programNode.body : [];
  for (const stmt of stmts) {
    const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (
      decl?.type === "TSTypeAliasDeclaration" &&
      decl.id?.type === "Identifier" &&
      typeof decl.id.name === "string" &&
      decl.typeAnnotation
    ) {
      aliases.set(decl.id.name, decl.typeAnnotation);
    }
  }
}

export const noRuntimeTypeofRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow runtime typeof checks on unparsed/opaque values; allow primitive narrowing of explicit non-unknown TypeScript unions.",
    },
    messages: {
      runtimeTypeof:
        "Avoid raw `typeof` checks on unparsed or opaque values. Decode external/JSON/unknown data with Zod 4 (`schema.safeParse(...)`, `z.discriminatedUnion`, `z.json()`); use `cause instanceof Error` (allowed by `@nkzw/no-instanceof`, valid in ES2023 & ESNext; or `Error.isError(cause)` on ESNext/Bun) for errors; for typed runtime unions (e.g. `string | Buffer`), annotate the union parameter explicitly so primitive narrowing is statically typed. Do NOT disguise `typeof` with `Object.prototype.toString.call(...)`, `Object(x)`, or vacuous wire guards.",
    },
    schema: [
      {
        type: "object",
        properties: {
          allowInTypeGuards: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ allowInTypeGuards: false }],
  },
  createOnce: (context: RuleContext) => {
    const aliases = new Map<string, AstNode>();

    return {
      Program: (programNode: AstNode) => {
        aliases.clear();
        collectTopLevelTypeAliases(programNode, aliases);
      },
      UnaryExpression: (node: AstNode) => {
        if (node.operator !== "typeof") {
          return;
        }

        const comparedTag = getComparedStringLiteral(node);
        if (comparedTag === "undefined") {
          return;
        }

        const allowInTypeGuards = context.options?.[0]?.allowInTypeGuards === true;
        if (allowInTypeGuards && isInsideTypeGuard(node)) {
          return;
        }

        if (comparedTag && isNarrowTypedUnionCheck(node, comparedTag, context, aliases)) {
          return;
        }

        context.report({ node, messageId: "runtimeTypeof" });
      },
    };
  },
};
