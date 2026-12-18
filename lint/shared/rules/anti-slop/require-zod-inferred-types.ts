import type { AstNode, RuleContext } from "./ast-types.ts";
import { compileOptionalPattern, isNonTestProdFile, normalizePath } from "./mimicry-constants.ts";

const DEFAULT_CONTRACT_SRC_RE =
  /(?:^|\/)(?:apps|packages|registry|src|core|store-pg|mastra|server|ui)\/.*(?:contracts?|schemas?)\.(?:ts|tsx)$|(?:^|\/)(?:contracts|schemas)\/.+\.(?:ts|tsx)$/;
const DEFAULT_ALL_PROD_SRC_RE = /(?:^|\/)(?:core|store-pg|mastra|server|ui)\/src\/.+\.(?:ts|tsx)$/;

const ZOD_INFER_KEYS = new Set(["infer", "input", "output"]);
const TS_CONTAINER_WRAPPERS = new Set([
  "Readonly",
  "Partial",
  "Required",
  "NonNullable",
  "Awaited",
  "Promise",
  "Array",
  "ReadonlyArray",
  "Set",
  "ReadonlySet",
  "Map",
  "ReadonlyMap",
  "ReturnType",
  "Parameters",
  "ConstructorParameters",
]);
const TS_KEY_FILTER_WRAPPERS = new Set(["Pick", "Omit", "Extract", "Exclude"]);
const TS_PRIMITIVE_KEY_TYPES = new Set(["TSStringKeyword", "TSNumberKeyword", "TSSymbolKeyword"]);

type FileTypeState = {
  importedPackageIdents: Set<string>;
  importedZodNames: Set<string>;
};

function isEnforcedProdFile(context: RuleContext): boolean {
  const path = normalizePath(context.filename);
  const opt = context.options?.[0];
  const fallback = opt?.scope === "all-prod" ? DEFAULT_ALL_PROD_SRC_RE : DEFAULT_CONTRACT_SRC_RE;
  const pattern = compileOptionalPattern(opt?.srcPattern, fallback);
  return pattern.test(path) && isNonTestProdFile(path);
}

function isZodNamespace(node: AstNode | undefined, importedZodNames: ReadonlySet<string>): boolean {
  if (!node) {
    return false;
  }

  return (
    node.type === "Identifier" && typeof node.name === "string" && importedZodNames.has(node.name)
  );
}

function isZodInferReference(node: AstNode, importedZodNames: ReadonlySet<string>): boolean {
  if (node.type !== "TSTypeReference" || node.typeName?.type !== "TSQualifiedName") {
    return false;
  }

  const right = node.typeName.right;
  const method = right?.type === "Identifier" ? right.name : undefined;
  return (
    typeof method === "string" &&
    ZOD_INFER_KEYS.has(method) &&
    isZodNamespace(node.typeName.left, importedZodNames)
  );
}

function rootIdentifierName(node: AstNode | undefined): string | undefined {
  if (!node) {
    return undefined;
  }

  if (node.type === "Identifier") {
    return node.name;
  }

  if (node.type === "TSQualifiedName") {
    return rootIdentifierName(node.left);
  }

  return undefined;
}

function isAllowedKeyFilterArg(node: AstNode | undefined, state: FileTypeState): boolean {
  if (!node) {
    return false;
  }

  if (node.type === "TSLiteralType") {
    return true;
  }

  if (node.type === "TSUnionType") {
    return (node.types ?? []).every((t) => isAllowedKeyFilterArg(t, state));
  }

  return isAllowedTypeNode(node, state);
}

function isAllowedWrapperType(node: AstNode, refName: string, state: FileTypeState): boolean {
  const params = node.typeArguments?.params ?? node.typeParameters?.params ?? [];
  if (params.length === 0) {
    return false;
  }

  if (TS_CONTAINER_WRAPPERS.has(refName)) {
    return params.every((p) => isAllowedTypeNode(p, state));
  }

  if (TS_KEY_FILTER_WRAPPERS.has(refName)) {
    return (
      isAllowedTypeNode(params[0], state) &&
      (params.length < 2 || isAllowedKeyFilterArg(params[1], state))
    );
  }

  if (refName === "Record" && params.length === 2) {
    const keyOk =
      (params[0] && TS_PRIMITIVE_KEY_TYPES.has(params[0].type)) ||
      isAllowedKeyFilterArg(params[0], state);
    return keyOk && isAllowedTypeNode(params[1], state);
  }

  return false;
}

function isAllowedTypeReference(node: AstNode, state: FileTypeState): boolean {
  if (isZodInferReference(node, state.importedZodNames)) {
    return true;
  }

  const root = rootIdentifierName(node.typeName);
  if (!root) {
    return false;
  }

  if (state.importedPackageIdents.has(root)) {
    const params = node.typeArguments?.params ?? node.typeParameters?.params ?? [];
    return params.every((p) => isAllowedTypeNode(p, state) || p.type === "TSLiteralType");
  }

  if (node.typeName?.type === "Identifier") {
    return isAllowedWrapperType(node, root, state);
  }

  return false;
}

function isAllowedTypeNode(node: AstNode | null | undefined, state: FileTypeState): boolean {
  if (!node) {
    return false;
  }

  if (node.type === "TSTypeLiteral") {
    return false;
  }

  if (node.type === "TSImportType") {
    return true;
  }

  if (node.type === "TSTypeReference") {
    return isAllowedTypeReference(node, state);
  }

  if (node.type === "TSTypeQuery") {
    const root = rootIdentifierName(node.exprName);
    return typeof root === "string" && state.importedPackageIdents.has(root);
  }

  if (node.type === "TSParenthesizedType" || node.type === "TSTypeOperator") {
    return isAllowedTypeNode(node.typeAnnotation, state);
  }

  if (node.type === "TSArrayType") {
    return isAllowedTypeNode(node.elementType, state);
  }

  if (node.type === "TSIndexedAccessType") {
    return isAllowedTypeNode(node.objectType, state);
  }

  if (node.type === "TSUnionType" || node.type === "TSIntersectionType") {
    return (
      (node.types ?? []).length > 0 && (node.types ?? []).every((t) => isAllowedTypeNode(t, state))
    );
  }

  return false;
}

function recordImportDeclaration(node: AstNode, state: FileTypeState): void {
  const rawSrc = typeof node.source?.value === "string" ? node.source.value : "";
  if (!rawSrc || rawSrc.startsWith(".") || rawSrc.startsWith("@/")) {
    return;
  }

  const isZodImport = rawSrc === "zod" || rawSrc.startsWith("zod/");
  for (const spec of node.specifiers ?? []) {
    const localName = spec.local?.type === "Identifier" ? spec.local.name : undefined;
    if (!localName) {
      continue;
    }

    state.importedPackageIdents.add(localName);
    if (isZodImport && (spec.type === "ImportNamespaceSpecifier" || spec.imported?.name === "z")) {
      state.importedZodNames.add(localName);
    }
  }
}

export const requireZodInferredTypesRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          scope: { enum: ["contracts", "all-prod"] },
          srcPattern: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Require contract and schema module types to be inferred from Zod (`z.infer`/`z.input`/`z.output`) or imported from installed packages rather than duplicated by hand.",
    },
    messages: {
      requireZodInferredType:
        "Contract/schema declaration '{{name}}' is not inferred from Zod (`z.infer<typeof ...>`) or derived from installed package types. Define a Zod 4 schema as the single source of truth.",
    },
  },
  createOnce: (context: RuleContext) => {
    const state: FileTypeState = {
      importedPackageIdents: new Set<string>(),
      importedZodNames: new Set<string>(),
    };

    return {
      Program: () => {
        state.importedPackageIdents.clear();
        state.importedZodNames.clear();
      },
      ImportDeclaration: (node: AstNode) => {
        if (isEnforcedProdFile(context)) {
          recordImportDeclaration(node, state);
        }
      },
      TSInterfaceDeclaration: (node: AstNode) => {
        if (!isEnforcedProdFile(context)) {
          return;
        }

        const name = node.id?.type === "Identifier" ? (node.id.name ?? "interface") : "interface";
        context.report({ node, messageId: "requireZodInferredType", data: { name } });
      },
      TSTypeAliasDeclaration: (node: AstNode) => {
        if (!isEnforcedProdFile(context)) {
          return;
        }

        if (isAllowedTypeNode(node.typeAnnotation, state)) {
          return;
        }

        const name = node.id?.type === "Identifier" ? (node.id.name ?? "type") : "type";
        context.report({ node, messageId: "requireZodInferredType", data: { name } });
      },
    };
  },
};
