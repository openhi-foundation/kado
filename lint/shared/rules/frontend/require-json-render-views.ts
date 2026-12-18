import type { Context, Node } from "./ast-types.ts";

const VIEW_ENTRY_RE = /(?:^|\/)ui\/src\/views\/[^/]+\/index\.tsx$/;
const VIEW_SRC_RE = /(?:^|\/)ui\/src\/views\/.+\.(?:ts|tsx)$/;
const PROSE_ASSEMBLER_NAMES = new Set([
  "narrativeOf",
  "headlineFor",
  "progressSentence",
  "flowSentence",
  "blockSentence",
  "SentenceText",
  "NarrativePanel",
]);

function normalizePath(filename: string | undefined): string {
  return (filename ?? "").replaceAll("\\", "/");
}

function isJsonRenderImport(source: string | undefined): boolean {
  if (!source) {
    return false;
  }
  return (
    source.includes("@json-render/") ||
    source.includes("json-render") ||
    source.includes("work-ui-registry") ||
    source.includes("use-json-render")
  );
}

function resolveName(node: Node): string | undefined {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") {
    return node.id.name;
  }
  return undefined;
}

export const requireJsonRenderViews = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require views in ui/src/views/ to render via json-render + workUiRegistry instead of handwritten prose/view concatenation.",
    },
  },
  createOnce: (context: Context) => {
    let hasJsonRender = false;
    let programNode: Node | null = null;
    const checkName = (node: Node) => {
      if (!VIEW_SRC_RE.test(normalizePath(context.filename))) {
        return;
      }
      const name = resolveName(node);
      if (name && PROSE_ASSEMBLER_NAMES.has(name)) {
        context.report({
          node,
          message: `Bespoke view prose assembler "${name}" is banned; render persisted narrative via json-render and workUiRegistry.`,
        });
      }
    };
    return {
      Program: (node: Node) => {
        hasJsonRender = false;
        programNode = node;
      },
      ImportDeclaration: (node: Node) => {
        if (isJsonRenderImport(node.source?.value)) {
          hasJsonRender = true;
        }
      },
      FunctionDeclaration: checkName,
      VariableDeclarator: checkName,
      "Program:exit": () => {
        const path = normalizePath(context.filename);
        if (VIEW_ENTRY_RE.test(path) && !hasJsonRender && programNode) {
          context.report({
            node: programNode,
            message:
              "View entry in `ui/src/views/*/index.tsx` must render through `json-render` + `workUiRegistry` rather than handwritten React card/table trees.",
          });
        }
      },
    };
  },
};
