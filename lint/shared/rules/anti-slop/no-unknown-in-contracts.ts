import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  compileOptionalPattern,
  isUiVendorComponentPath,
  normalizePath,
} from "./mimicry-constants.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const DEFAULT_CONTRACT_SRC_RE = /(?:^|\/)(?:apps|packages|registry|src|core|mastra|server|ui)\//;
const EXCLUDED_FILE_RE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:\/__tests__\/)|(?:^|\/)lint\/|(?:^|\/)tools\//;
const SCHEMA_FILE_RE =
  /(?:\/schemas\/|\.schemas?\.[jt]sx?$|-contracts?\.[jt]sx?$|-schema\.[jt]sx?$)/i;
const SCHEMA_VAR_RE = /schema$/i;

function isContractScopeFile(context: RuleContext): boolean {
  const path = normalizePath(context.filename);
  if (!path) {
    return true;
  }

  if (EXCLUDED_FILE_RE.test(path) || isUiVendorComponentPath(path)) {
    return false;
  }

  const srcRe = compileOptionalPattern(context.options?.[0]?.srcPattern, DEFAULT_CONTRACT_SRC_RE);
  return srcRe.test(path);
}

function isSchemaFile(filename: string | undefined): boolean {
  return SCHEMA_FILE_RE.test(normalizePath(filename));
}

function hasAncestor(node: AstNode, predicate: (ancestor: AstNode) => boolean): boolean {
  let curr = node.parent ?? null;
  while (curr && curr.type !== "Program") {
    if (predicate(curr)) {
      return true;
    }

    curr = curr.parent ?? null;
  }

  return false;
}

function isExportDecl(node: AstNode): boolean {
  return node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration";
}

function isExportedContractType(node: AstNode): boolean {
  return (
    (node.type === "TSInterfaceDeclaration" || node.type === "TSTypeAliasDeclaration") &&
    Boolean(node.parent && isExportDecl(node.parent))
  );
}

function isSchemaVariableDeclarator(node: AstNode): boolean {
  return (
    node.type === "VariableDeclarator" &&
    node.id?.type === "Identifier" &&
    SCHEMA_VAR_RE.test(node.id.name ?? "")
  );
}

function isZodUnknownOrAnyCall(node: AstNode): boolean {
  const callee = unwrapParens(node.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  if (
    callee.object?.type !== "Identifier" ||
    (callee.object.name !== "z" && callee.object.name !== "zod")
  ) {
    return false;
  }

  const method = getPropName(callee.property);
  return method === "unknown" || method === "any";
}

function isAllowedCauseUnknown(node: AstNode): boolean {
  if (node.type !== "TSUnknownKeyword") {
    return false;
  }

  const typeAnn = node.parent;
  if (!typeAnn || typeAnn.type !== "TSTypeAnnotation") {
    return false;
  }

  const owner = typeAnn.parent;
  if (!owner) {
    return false;
  }

  if (owner.type === "Identifier" && owner.name === "cause") {
    return true;
  }

  return (
    owner.type === "TSPropertySignature" && !owner.computed && getPropName(owner.key) === "cause"
  );
}

function checkKeyword(context: RuleContext, node: AstNode): void {
  if (!isContractScopeFile(context) || isAllowedCauseUnknown(node)) {
    return;
  }

  if (hasAncestor(node, isExportedContractType) || hasAncestor(node, isSchemaVariableDeclarator)) {
    context.report({ node, messageId: "noUnknownInContracts" });
  }
}

export const noUnknownInContractsRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          srcPattern: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Disallow unknown/any and z.unknown()/z.any() in exported contracts and Zod schemas.",
    },
    messages: {
      noUnknownInContracts:
        "Do not use 'unknown' / 'z.unknown()' in exported contracts or schemas; model JSON payloads with Zod 4 'z.json()' or explicit discriminated unions.",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (!isContractScopeFile(context) || !isZodUnknownOrAnyCall(node)) {
        return;
      }

      if (
        isSchemaFile(context.filename) ||
        hasAncestor(node, isExportDecl) ||
        hasAncestor(node, isSchemaVariableDeclarator)
      ) {
        context.report({ node, messageId: "noUnknownInContracts" });
      }
    },
    TSUnknownKeyword: (node: AstNode) => checkKeyword(context, node),
    TSAnyKeyword: (node: AstNode) => checkKeyword(context, node),
  }),
};
