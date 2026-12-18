import { getJsxAttrName } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const HEX_COLOR_RE =
  /(?:^|[\s"'`[(:])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?:$|[\s"'`\]);,])/;
const COLOR_FN_RE = /\b(?:rgba?|hsla?|oklch)\s*\([^)]+\)/i;

const readTemplateValue = (node: Node): string | null => {
  const val = node.value as { cooked?: unknown; raw?: unknown } | undefined;
  if (typeof val?.cooked === "string") {
    return val.cooked;
  }
  return typeof val?.raw === "string" ? val.raw : null;
};

const isJsxStyleScope = (context: Context): boolean => {
  const opt = context.options?.[0];
  return (
    typeof opt === "object" &&
    opt !== null &&
    "scope" in opt &&
    (opt as { scope?: unknown }).scope === "jsx-style"
  );
};

const isInsideJsxStyleOrClassName = (node: Node): boolean => {
  let curr = node.parent ?? undefined;
  while (curr) {
    if (curr.type === "JSXAttribute") {
      const attr = getJsxAttrName(curr);
      return attr === "style" || attr === "className";
    }
    if (
      curr.type === "FunctionDeclaration" ||
      curr.type === "FunctionExpression" ||
      curr.type === "ArrowFunctionExpression" ||
      curr.type === "Program"
    ) {
      return false;
    }
    curr = curr.parent ?? undefined;
  }
  return false;
};

const checkColorText = (context: Context, node: Node, text: string): void => {
  if (isJsxStyleScope(context) && !isInsideJsxStyleOrClassName(node)) {
    return;
  }
  if (HEX_COLOR_RE.test(text) || COLOR_FN_RE.test(text)) {
    context.report({
      node,
      message:
        "Hardcoded color literal (#hex, rgb/rgba, hsl/hsla, oklch) is prohibited. Use semantic design tokens or CSS variables.",
    });
  }
};

export const noHardcodedHexColors = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow hardcoded #hex, rgb/rgba, hsl/hsla, and oklch color literals.",
    },
    schema: [
      {
        type: "object",
        properties: {
          scope: { enum: ["all", "jsx-style"] },
        },
        additionalProperties: false,
      },
    ],
  },
  createOnce: (context: Context) => ({
    Literal: (node: Node) => {
      if (typeof node.value === "string") {
        checkColorText(context, node, node.value);
      }
    },
    TemplateElement: (node: Node) => {
      const text = readTemplateValue(node);
      if (text !== null) {
        checkColorText(context, node, text);
      }
    },
  }),
};
