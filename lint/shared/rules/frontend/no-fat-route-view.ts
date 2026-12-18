import { getNodeIdentifierName, isIdentifier } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const ROUTE_VIEW_FILE_RE = /(?:^|\/)(?:app\/routes|src\/routes|src\/views|pages)\/.+\.tsx$/;
const TEST_FILE_RE = /\.(?:test|spec)\.tsx$/;
const INLINE_REGISTRY_NAME_RE =
  /[A-Z][A-Z0-9_]*_REGISTRY$|^[A-Z]\w*Registry$|^toolbarItems$|^tabRegistry$/;
const STRUCTURAL_HTML_TAGS = new Set([
  "main",
  "header",
  "section",
  "aside",
  "form",
  "table",
  "article",
]);

const isTargetRouteViewFile = (filename: string | undefined): boolean => {
  const normalizedPath = (filename ?? "").replaceAll("\\", "/");
  return ROUTE_VIEW_FILE_RE.test(normalizedPath) && !TEST_FILE_RE.test(normalizedPath);
};

const countNonBlankCodeLines = (text: string): number => {
  const lines = text.split(/\r?\n/);
  let count = 0;
  let inBlockComment = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    if (inBlockComment) {
      if (trimmed.includes("*/")) {
        inBlockComment = false;
      }
      continue;
    }

    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) {
        inBlockComment = true;
      }
      continue;
    }

    if (trimmed.startsWith("//")) {
      continue;
    }

    count += 1;
  }

  return count;
};

export const noFatRouteView = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep route/view entry files thin (<100 code lines) without inline registries or createContext calls.",
    },
  },
  createOnce: (context: Context) => {
    let jsxElementCount = 0;
    let structuralTagCount = 0;
    let isTarget = false;

    return {
      Program: () => {
        jsxElementCount = 0;
        structuralTagCount = 0;
        isTarget = isTargetRouteViewFile(context.filename);
      },
      VariableDeclarator: (node: Node) => {
        if (!isTarget) {
          return;
        }

        const varName = getNodeIdentifierName(node.id);
        if (!varName || !INLINE_REGISTRY_NAME_RE.test(varName)) {
          return;
        }

        context.report({
          node,
          message: `Inline registry "${varName}" declared inside route/view entry file. Extract registries into sibling *Toolbar/*Body/*Registries modules.`,
        });
      },
      CallExpression: (node: Node) => {
        if (!isTarget) {
          return;
        }

        const callee = node.callee;
        const isCreateContext =
          isIdentifier(callee, "createContext") ||
          (callee?.type === "MemberExpression" &&
            isIdentifier(callee.object, "React") &&
            isIdentifier(callee.property, "createContext"));

        if (isCreateContext) {
          context.report({
            node,
            message:
              "Inline React createContext() inside route/view entry file. Move context definitions into a dedicated feature/provider module.",
          });
        }
      },
      JSXOpeningElement: (node: Node) => {
        if (!isTarget) {
          return;
        }

        jsxElementCount += 1;
        const tagName = getNodeIdentifierName(node);
        if (tagName && STRUCTURAL_HTML_TAGS.has(tagName)) {
          structuralTagCount += 1;
        }
      },
      "Program:exit": (node: Node) => {
        if (!isTarget) {
          return;
        }

        const sourceText = context.sourceCode?.text;
        const codeLines =
          typeof sourceText === "string"
            ? countNonBlankCodeLines(sourceText)
            : (node.loc?.end.line ?? 0);

        if (codeLines > 100 && (structuralTagCount >= 2 || jsxElementCount >= 15)) {
          context.report({
            node,
            message: `Fat route/view entry file (${codeLines} code lines, ${jsxElementCount} JSX elements). Keep route entries <=100 lines and compose sibling *Toolbar and *Body facades.`,
          });
        }
      },
    };
  },
};
