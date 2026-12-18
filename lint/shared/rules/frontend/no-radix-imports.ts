import type { Context, Node } from "./ast-types.ts";

const MESSAGE =
  "Direct '@radix-ui/*' or 'radix-ui' import is banned — use Base UI (@base-ui/react), shadcn/ui, or coss primitives.";

const isRadixSpecifier = (value: unknown): boolean =>
  typeof value === "string" &&
  (value === "radix-ui" || value.startsWith("radix-ui/") || value.startsWith("@radix-ui/"));

export const noRadixImports = {
  meta: {
    type: "problem",
    docs: {
      description: "Ban direct @radix-ui/* and radix-ui imports in favor of Base UI primitives.",
    },
  },
  createOnce: (context: Context) => {
    const check = (node: Node) => {
      if (isRadixSpecifier(node.source?.value)) {
        context.report({ node: (node.source as Node | undefined) ?? node, message: MESSAGE });
      }
    };
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
    };
  },
};
