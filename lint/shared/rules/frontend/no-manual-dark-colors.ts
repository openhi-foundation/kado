import type { Context, Node } from "./ast-types.ts";

const MANUAL_DARK_COLOR_RE = /(?:^|[\s"'`:])dark:(?:bg|text|border|ring|from|to|via|fill|stroke)-/;

const readTemplateValue = (node: Node): string | null => {
  const val = node.value as { cooked?: unknown; raw?: unknown } | undefined;
  if (typeof val?.cooked === "string") {
    return val.cooked;
  }
  return typeof val?.raw === "string" ? val.raw : null;
};

const checkText = (context: Context, node: Node, text: string): void => {
  if (MANUAL_DARK_COLOR_RE.test(text)) {
    context.report({
      node,
      message:
        "Manual dark:* color overrides are prohibited. Use semantic CSS token classes that adapt automatically.",
    });
  }
};

export const noManualDarkColors = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow manual dark: color overrides.",
    },
  },
  createOnce: (context: Context) => ({
    Literal: (node: Node) => {
      if (typeof node.value === "string") {
        checkText(context, node, node.value);
      }
    },
    TemplateElement: (node: Node) => {
      const text = readTemplateValue(node);
      if (text !== null) {
        checkText(context, node, text);
      }
    },
  }),
};
