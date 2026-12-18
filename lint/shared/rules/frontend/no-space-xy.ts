import type { Context, Node } from "./ast-types.ts";

const SPACE_XY_RE = /(?:^|[\s"'`:])-?space-[xy]-[^\s"'`]+/;

const readTemplateValue = (node: Node): string | null => {
  const val = node.value as { cooked?: unknown; raw?: unknown } | undefined;
  if (typeof val?.cooked === "string") {
    return val.cooked;
  }
  return typeof val?.raw === "string" ? val.raw : null;
};

const checkText = (context: Context, node: Node, text: string): void => {
  const match = SPACE_XY_RE.exec(text);
  if (match) {
    context.report({
      node,
      message: `Use flex/grid with gap-* instead of "${match[0].trim()}".`,
    });
  }
};

export const noSpaceXy = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow space-x-* and space-y-* classes in favor of flex/grid gap-*.",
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
