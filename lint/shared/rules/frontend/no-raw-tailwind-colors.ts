import type { Context, Node } from "./ast-types.ts";

const RAW_TAILWIND_COLOR_RE =
  /(?:^|[\s"'`:])(?:bg|text|border|ring|from|to|via|fill|stroke|decoration|outline)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-\d{2,3})?(?:\/\d+)?(?=$|[\s"'`])/;

const readTemplateValue = (node: Node): string | null => {
  const val = node.value as { cooked?: unknown; raw?: unknown } | undefined;
  if (typeof val?.cooked === "string") {
    return val.cooked;
  }
  return typeof val?.raw === "string" ? val.raw : null;
};

const checkText = (context: Context, node: Node, text: string): void => {
  const match = RAW_TAILWIND_COLOR_RE.exec(text);
  if (match) {
    context.report({
      node,
      message: `Raw Tailwind palette class "${match[0].trim()}" is prohibited. Use semantic theme tokens (bg-background, text-foreground, text-muted-foreground, border-border, etc.).`,
    });
  }
};

export const noRawTailwindColors = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow raw Tailwind palette color utility classes.",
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
