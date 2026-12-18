import type { AstNode, RuleContext } from "./ast-types.ts";
import { normalizePath } from "./mimicry-constants.ts";

const PROCESSORS_SRC_RE = /(?:^|\/)server\/src\/mastra\/processors\//;

function isProcessorsFile(filename: string | undefined): boolean {
  return PROCESSORS_SRC_RE.test(normalizePath(filename));
}

function isDirectExport(node: AstNode): boolean {
  return (
    node.parent?.type === "ExportNamedDeclaration" ||
    node.parent?.type === "ExportDefaultDeclaration"
  );
}

export const noHandRolledProcessorInterfacesRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow exported TypeScript interfaces in server/src/mastra/processors/**; use Zod 4 z.strictObject() + z.infer<>.",
    },
    messages: {
      handRolledInterface:
        "Do not export TypeScript `interface` declarations from `server/src/mastra/processors/**`; define a Zod 4 `z.strictObject(...)` schema and export `z.infer<typeof ...>` instead.",
    },
  },
  createOnce: (context: RuleContext) => {
    const localInterfaces = new Map<string, AstNode>();
    return {
      Program: () => {
        localInterfaces.clear();
      },
      TSInterfaceDeclaration: (node: AstNode) => {
        if (!isProcessorsFile(context.filename)) {
          return;
        }
        if (isDirectExport(node)) {
          context.report({ node, messageId: "handRolledInterface" });
          return;
        }
        const name = node.id?.type === "Identifier" ? node.id.name : undefined;
        if (name) {
          localInterfaces.set(name, node);
        }
      },
      ExportNamedDeclaration: (node: AstNode) => {
        if (!isProcessorsFile(context.filename) || node.declaration) {
          return;
        }
        for (const spec of node.specifiers ?? []) {
          const localName = spec.local?.type === "Identifier" ? spec.local.name : undefined;
          if (localName && localInterfaces.has(localName)) {
            context.report({ node: spec, messageId: "handRolledInterface" });
          }
        }
      },
    };
  },
};
