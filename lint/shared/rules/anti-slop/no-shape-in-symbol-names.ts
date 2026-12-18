import type { CreateOnceRule, ESTree } from "@oxlint/plugins";

export const noStructuralSymbolNamesRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        'Disallow the case-insensitive substring "shape" in JavaScript, TypeScript, private, and JSX symbol names.',
    },
    messages: {
      forbiddenSymbolName:
        'Rename symbol "{{name}}" for its domain role; "shape" describes structure rather than ownership.',
    },
    schema: [
      {
        type: "object",
        properties: {
          allowedIdentifiers: {
            type: "array",
            items: { type: "string", minLength: 1 },
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ allowedIdentifiers: [] }],
  },
  createOnce(context) {
    let allowed = new Set<unknown>();
    const check = (node: ESTree.Node): void => {
      if (
        node.type !== "Identifier" &&
        node.type !== "PrivateIdentifier" &&
        node.type !== "JSXIdentifier"
      ) {
        return;
      }
      const { name, parent } = node;
      if (
        name.toLowerCase().includes("shape") &&
        !allowed.has(name) &&
        !(parent.type === "MemberExpression" && parent.property === node && !parent.computed)
      ) {
        context.report({ node, messageId: "forbiddenSymbolName", data: { name } });
      }
    };
    return {
      before() {
        const [options] = context.options;
        const values =
          options && typeof options === "object" && "allowedIdentifiers" in options
            ? options.allowedIdentifiers
            : null;
        allowed = new Set(Array.isArray(values) ? values : []);
      },
      Identifier: check,
      PrivateIdentifier: check,
      JSXIdentifier: check,
    };
  },
};
