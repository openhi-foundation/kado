import type { Context, Node } from "./ast-types.ts";

const DIMENSION_TOKEN_RE = /^((?:[^\s:]+:)*)(w|h)-([^\s]+)$/;

const readTemplateValue = (node: Node): string | null => {
  const val = node.value as { cooked?: unknown; raw?: unknown } | undefined;
  if (typeof val?.cooked === "string") {
    return val.cooked;
  }
  return typeof val?.raw === "string" ? val.raw : null;
};

const findEqualDimensionPair = (text: string): { prefix: string; size: string } | null => {
  const widths = new Map<string, Set<string>>();
  const heights = new Map<string, Set<string>>();

  for (const token of text.split(/\s+/)) {
    const match = DIMENSION_TOKEN_RE.exec(token);
    if (!match) {
      continue;
    }
    const prefix = match[1] ?? "";
    const axis = match[2];
    const size = match[3] ?? "";
    const target = axis === "w" ? widths : heights;
    const other = axis === "w" ? heights : widths;
    if (other.get(prefix)?.has(size)) {
      return { prefix, size };
    }
    let bucket = target.get(prefix);
    if (!bucket) {
      bucket = new Set<string>();
      target.set(prefix, bucket);
    }
    bucket.add(size);
  }
  return null;
};

const checkText = (context: Context, node: Node, text: string): void => {
  if (!text.includes("w-") || !text.includes("h-")) {
    return;
  }
  const pair = findEqualDimensionPair(text);
  if (pair) {
    context.report({
      node,
      message: `Use "${pair.prefix}size-${pair.size}" instead of "${pair.prefix}w-${pair.size} ${pair.prefix}h-${pair.size}".`,
    });
  }
};

export const preferSizeShorthand = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Require size-N shorthand instead of equal w-N and h-N utility pairs.",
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
