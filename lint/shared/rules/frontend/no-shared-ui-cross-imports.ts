import { getNodeIdentifierName } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const SHARED_UI_FILE_RE =
  /(?:^|\/)(?:packages\/ui\/|registry\/core\/|(?:apps\/[^/]+\/)?src\/components\/(?:ui|shared)\/)/;

const APP_OR_TRANSPORT_IMPORT_RE =
  /(?:^|\/)(?:apps\/|packages\/(?:dashboard|frontend)\b|routes\/|trpc\b)/;

const BARREL_BYPASS_RE = /(?:^|\/)packages\/ui\/src\//;

const APP_LOCAL_COMPONENT_RE =
  /(?:^|\/)(?:apps\/[^/]+\/src|packages\/(?:dashboard|frontend)\/(?:src|app))\/components\/(?!ui\/|reui\/)[^/]+\.tsx$/;

const CANONICAL_PRIMITIVES = new Set([
  "Button",
  "Input",
  "Select",
  "Dialog",
  "Badge",
  "Card",
  "Tabs",
  "Tooltip",
  "Popover",
  "Checkbox",
  "Switch",
  "Table",
]);

const normalizePath = (filename: string | undefined): string =>
  (filename ?? "").replaceAll("\\", "/");

type ImportOptions = {
  readonly forbiddenPackagePrefixes?: readonly string[];
  readonly sharedUiPackages?: readonly string[];
};

type ImportPolicy = {
  path: string;
  options: ImportOptions;
};

const checkImportSource = (context: Context, node: Node, policy: ImportPolicy): void => {
  const sourceVal = node.source?.value;

  if (typeof sourceVal !== "string" || sourceVal.length === 0) {
    return;
  }

  const { path, options } = policy;
  if (
    SHARED_UI_FILE_RE.test(path) &&
    (APP_OR_TRANSPORT_IMPORT_RE.test(sourceVal) ||
      options.forbiddenPackagePrefixes?.some(
        (prefix) => sourceVal === prefix || sourceVal.startsWith(`${prefix}/`),
      ))
  ) {
    context.report({
      node,
      message: `Shared UI module must not import app, route, or transport specifier "${sourceVal}". Keep shared UI domain- and transport-free.`,
    });
    return;
  }

  if (
    !path.includes("packages/ui/") &&
    (BARREL_BYPASS_RE.test(sourceVal) ||
      (options.sharedUiPackages ?? ["@repo/ui"]).some((pkg) => sourceVal.startsWith(`${pkg}/src/`)))
  ) {
    context.report({
      node,
      message: `Do not bypass the shared UI package barrel with internal import "${sourceVal}". Import from the package public entrypoint.`,
    });
  }
};

const checkPrimitiveFork = (context: Context, node: Node, name: string | undefined): void => {
  if (!name || !CANONICAL_PRIMITIVES.has(name)) {
    return;
  }

  context.report({
    node,
    message: `App-local fork of canonical UI primitive "${name}" detected outside components/ui/. Import and compose the shared UI primitive instead.`,
  });
};

export const noSharedUiCrossImports = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          forbiddenPackagePrefixes: { type: "array", items: { type: "string", minLength: 1 } },
          sharedUiPackages: { type: "array", items: { type: "string", minLength: 1 } },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Prevent shared UI cross-layer app/transport imports, barrel bypasses, and app-local UI primitive forks.",
    },
  },
  createOnce: (context: Context) => {
    const policy: ImportPolicy = { path: "", options: {} };
    const check = (node: Node) => checkImportSource(context, node, policy);
    return {
      before: () => {
        policy.path = normalizePath(context.filename);
        policy.options = (context.options?.[0] as ImportOptions | undefined) ?? {};
      },
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      FunctionDeclaration: (node: Node) => {
        if (
          APP_LOCAL_COMPONENT_RE.test(policy.path) &&
          node.parent?.type === "ExportNamedDeclaration"
        ) {
          checkPrimitiveFork(context, node, getNodeIdentifierName(node.id));
        }
      },
      VariableDeclarator: (node: Node) => {
        if (
          APP_LOCAL_COMPONENT_RE.test(policy.path) &&
          node.parent?.parent?.type === "ExportNamedDeclaration" &&
          node.init &&
          (node.init.type === "ArrowFunctionExpression" || node.init.type === "FunctionExpression")
        ) {
          checkPrimitiveFork(context, node, getNodeIdentifierName(node.id));
        }
      },
    };
  },
};
