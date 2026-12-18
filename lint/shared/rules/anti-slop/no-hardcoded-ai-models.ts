import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { AstNode, RuleContext } from "./ast-types.ts";
import { normalizePath } from "./mimicry-constants.ts";
import { getPropName } from "./mimicry-helpers.ts";

const ALL_CAPS_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const DEFAULT_SHARED_REGISTRY_PATHS = ["packages/types/src/ai-models.ts", "core/src/ai-models.ts"];
const MODEL_PROPERTY_KEYS = new Set(["model", "modelId", "fallback"]);

type OxcParseResult = {
  readonly program: AstNode;
  readonly errors: readonly unknown[];
};

type OxcParserModule = {
  readonly parseSync: (
    filename: string,
    source: string,
    opts: { sourceType: string; lang: string },
  ) => OxcParseResult;
};

type TsSyntaxNode = {
  readonly kind: number;
  readonly name?: { readonly text?: string };
  readonly initializer?: { readonly text?: string; readonly kind?: number };
  readonly moduleSpecifier?: { readonly text?: string };
  forEachChild: (cb: (child: TsSyntaxNode) => void) => void;
};

type TypeScriptModule = {
  readonly SyntaxKind: {
    readonly PropertyAssignment: number;
    readonly VariableDeclaration: number;
    readonly StringLiteral: number;
    readonly NoSubstitutionTemplateLiteral: number;
    readonly ImportDeclaration: number;
    readonly ExportDeclaration: number;
  };
  readonly ScriptTarget: { readonly Latest: number };
  readonly createSourceFile: (
    file: string,
    source: string,
    target: number,
    setParentNodes: boolean,
  ) => TsSyntaxNode;
};

const requireFromHere = createRequire(import.meta.url);
const registryCache = new Map<string, Set<string>>();

let oxcParserCache: OxcParserModule | null | undefined;
let tsModuleCache: TypeScriptModule | null | undefined;

function loadOxcParser(): OxcParserModule | null {
  if (oxcParserCache !== undefined) {
    return oxcParserCache;
  }

  try {
    oxcParserCache = requireFromHere("oxc-parser") as OxcParserModule;
  } catch {
    oxcParserCache = null;
  }
  return oxcParserCache;
}

function loadTypeScript(): TypeScriptModule | null {
  if (tsModuleCache !== undefined) {
    return tsModuleCache;
  }

  try {
    tsModuleCache = requireFromHere("typescript") as TypeScriptModule;
  } catch {
    tsModuleCache = null;
  }
  return tsModuleCache;
}

function isAstNode(value: unknown): value is AstNode {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as AstNode).type === "string",
  );
}

function importsSharedPackageFromOxc(program: AstNode, prefixes: readonly string[]): boolean {
  const stmts = Array.isArray(program.body) ? program.body : [];
  for (const stmt of stmts) {
    if (
      (stmt.type === "ImportDeclaration" ||
        stmt.type === "ExportNamedDeclaration" ||
        stmt.type === "ExportAllDeclaration") &&
      stmt.source?.type === "Literal" &&
      typeof stmt.source.value === "string"
    ) {
      const src = stmt.source.value;
      if (prefixes.some((p) => src === p || src.startsWith(`${p}/`))) {
        return true;
      }
    }
  }
  return false;
}

function collectOxcRegistryIds(node: unknown, out: Set<string>): void {
  const pending = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!isAstNode(current)) {
      continue;
    }

    if (current.type === "Property") {
      const key = getPropName(current.key);
      const value = current.value;
      if (
        key &&
        ALL_CAPS_KEY_RE.test(key) &&
        isAstNode(value) &&
        value.type === "Literal" &&
        typeof value.value === "string"
      ) {
        out.add(value.value);
      }
    }

    for (const val of Object.values(current)) {
      if (Array.isArray(val)) {
        for (const child of val) {
          pending.push(child);
        }
      } else if (isAstNode(val)) {
        pending.push(val);
      }
    }
  }
}

function parseRegistryWithTypeScript(
  registryPath: string,
  source: string,
  prefixes: readonly string[],
  out: Set<string>,
): boolean {
  const ts = loadTypeScript();
  if (!ts) {
    return false;
  }

  const sf = ts.createSourceFile(registryPath, source, ts.ScriptTarget.Latest, false);
  let usesShared = false;
  const isStrKind = (k: number | undefined): boolean =>
    k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral;

  const pending: TsSyntaxNode[] = [sf];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) {
      continue;
    }

    if (
      (node.kind === ts.SyntaxKind.ImportDeclaration ||
        node.kind === ts.SyntaxKind.ExportDeclaration) &&
      typeof node.moduleSpecifier?.text === "string"
    ) {
      const src = node.moduleSpecifier.text;
      if (prefixes.some((p) => src === p || src.startsWith(`${p}/`))) {
        usesShared = true;
      }
    }

    if (
      node.kind === ts.SyntaxKind.PropertyAssignment &&
      typeof node.name?.text === "string" &&
      ALL_CAPS_KEY_RE.test(node.name.text) &&
      isStrKind(node.initializer?.kind) &&
      typeof node.initializer?.text === "string"
    ) {
      out.add(node.initializer.text);
    }

    node.forEachChild((child) => {
      pending.push(child);
    });
  }

  return usesShared;
}

function findSharedRegistry(fromDir: string, sharedPaths: readonly string[]): string | null {
  let dir = fromDir;
  for (let depth = 0; depth < 12; depth++) {
    for (const rel of sharedPaths) {
      const candidate = join(dir, rel);
      if (existsSync(candidate)) {
        return candidate;
      }
    }

    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }

  return null;
}

function findLocalRegistry(startDir: string): string | null {
  let dir = startDir;
  for (let depth = 0; depth < 12; depth++) {
    const candidate = join(dir, "ai-models.ts");
    if (existsSync(candidate)) {
      return candidate;
    }

    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }

  return null;
}

function loadRegistryIds(
  registryPath: string,
  sharedPaths: readonly string[],
  prefixes: readonly string[],
  seen: Set<string>,
): Set<string> {
  if (seen.has(registryPath)) {
    return new Set();
  }

  const cacheKey = JSON.stringify([registryPath, sharedPaths, prefixes]);
  const cached = registryCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  seen.add(registryPath);
  const ids = new Set<string>();

  try {
    const source = readFileSync(registryPath, "utf8");
    let usesShared = false;
    const oxc = loadOxcParser();
    if (oxc) {
      const parsed = oxc.parseSync(registryPath, source, { sourceType: "module", lang: "ts" });
      if (parsed.errors.length === 0) {
        collectOxcRegistryIds(parsed.program, ids);
        usesShared = importsSharedPackageFromOxc(parsed.program, prefixes);
      }
    } else {
      usesShared = parseRegistryWithTypeScript(registryPath, source, prefixes, ids);
    }

    if (usesShared) {
      const shared = findSharedRegistry(dirname(registryPath), sharedPaths);
      if (shared && shared !== registryPath) {
        for (const id of loadRegistryIds(shared, sharedPaths, prefixes, seen)) {
          ids.add(id);
        }
      }
    }
  } catch {
    // Unreadable registry stays inert rather than crashing lint.
  }

  registryCache.set(cacheKey, ids);
  return ids;
}

function isShortModelContext(node: AstNode): boolean {
  if (typeof node.value !== "string" || node.value.length >= 6) {
    return true;
  }

  const parent = node.parent;
  if (parent?.type === "Property") {
    const key = getPropName(parent.key);
    return typeof key === "string" && MODEL_PROPERTY_KEYS.has(key);
  }

  return false;
}

export const noHardcodedAiModelsRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          sharedRegistryPaths: { type: "array", items: { type: "string" } },
          sharedPackagePrefixes: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Ban hardcoded AI model id string literals declared in the package or shared `ai-models.ts` SSOT registry.",
    },
    messages: {
      hardcodedAiModel:
        "Hardcoded AI model id — this literal is declared in the AI model SSOT registry (`ai-models.ts`). Import it instead of repeating the literal.",
    },
  },
  createOnce: (context: RuleContext) => {
    let ids: Set<string> | null = null;

    return {
      before: () => {
        const filename = normalizePath(context.physicalFilename ?? context.filename);
        if (!filename || filename.endsWith("/ai-models.ts") || filename === "ai-models.ts") {
          ids = null;
          return false;
        }

        const opt = context.options?.[0];
        const sharedPaths = opt?.sharedRegistryPaths ?? DEFAULT_SHARED_REGISTRY_PATHS;
        const prefixes = opt?.sharedPackagePrefixes ?? [];
        const dir = dirname(filename);
        const registry = findLocalRegistry(dir) ?? findSharedRegistry(dir, sharedPaths);
        ids = registry ? loadRegistryIds(registry, sharedPaths, prefixes, new Set()) : null;
        if (!ids || ids.size === 0) {
          return false;
        }
        return true;
      },
      Literal: (node: AstNode) => {
        if (
          ids &&
          typeof node.value === "string" &&
          ids.has(node.value) &&
          isShortModelContext(node)
        ) {
          context.report({ node, messageId: "hardcodedAiModel" });
        }
      },
    };
  },
};
