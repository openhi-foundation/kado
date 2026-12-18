import type { Context, Node } from "./ast-types.ts";

const DOT_SERVER_SPECIFIER_RE = /\.server(?:[./].*)?$/;
const SERVER_OWNED_FILE_RE = /(?:^|\/)server\/|[.-]server\.[cm]?[jt]sx?$/;

const reportIfDotServer = (context: Context, node: Node, specifier: unknown): void => {
  const normalizedPath = (context.filename ?? "").replaceAll("\\", "/");
  if (SERVER_OWNED_FILE_RE.test(normalizedPath)) {
    return;
  }

  if (typeof specifier !== "string" || !DOT_SERVER_SPECIFIER_RE.test(specifier)) {
    return;
  }

  context.report({
    node,
    message: `Client/UI modules must not import "*.server" module "${specifier}" directly. Expose a "*-server.ts" server-function boundary instead.`,
  });
};

export const noClientServerImport = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow importing *.server modules from client, UI, or route entry files.",
    },
  },
  createOnce: (context: Context) => ({
    ImportDeclaration: (node: Node) => reportIfDotServer(context, node, node.source?.value),
    ExportNamedDeclaration: (node: Node) => {
      if (node.source) {
        reportIfDotServer(context, node, node.source.value);
      }
    },
    ExportAllDeclaration: (node: Node) => reportIfDotServer(context, node, node.source?.value),
    ImportExpression: (node: Node) => reportIfDotServer(context, node, node.source?.value),
  }),
};
