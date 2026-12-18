import type { AstNode, RuleContext } from "./ast-types.ts";

const CHILD_FIELDS = [
  "left",
  "right",
  "test",
  "consequent",
  "alternate",
  "argument",
  "object",
  "property",
  "callee",
  "expression",
  "value",
  "body",
] as const;

const ARRAY_FIELDS = ["arguments", "elements", "properties", "expressions", "body"] as const;

function isAstNode(val: unknown): val is AstNode {
  return Boolean(val && typeof val === "object" && !Array.isArray(val) && "type" in val);
}

function getPropName(node: AstNode | undefined | null): string | null {
  if (!node) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

function collectSingleChildren(node: AstNode): AstNode[] {
  const record = node as Record<string, unknown>;
  return CHILD_FIELDS.flatMap((key) => {
    const child = record[key];
    return isAstNode(child) ? [child] : [];
  });
}

function collectArrayChildren(node: AstNode): AstNode[] {
  const record = node as Record<string, unknown>;
  return ARRAY_FIELDS.flatMap((key) => {
    const list = record[key];
    return Array.isArray(list) ? list.filter(isAstNode) : [];
  });
}

export const noSyntheticUiTelemetryRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          telemetryField: { type: "string", minLength: 1 },
          syntheticIdentifiers: { type: "array", items: { type: "string", minLength: 1 } },
          syntheticNumbers: { type: "array", items: { type: "number" } },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description: "Disallow fabricating a configured telemetry field from known synthetic inputs.",
    },
    messages: {
      syntheticTelemetry:
        "Do not fabricate `{{telemetryField}}` from `{{value}}`; consume real telemetry instead.",
    },
  },
  createOnce: (context: RuleContext) => {
    let telemetryField = "";
    let identifiers: readonly string[] = [];
    let numbers: readonly number[] = [];

    const check = (node: AstNode, expr: AstNode | undefined | null) => {
      const pending = expr ? [expr] : [];
      while (pending.length > 0) {
        const child = pending.pop();
        if (!child) {
          continue;
        }
        const value = child.type === "Identifier" ? child.name : child.value;
        if (
          (child.type === "Identifier" &&
            typeof value === "string" &&
            identifiers.includes(value)) ||
          (child.type === "Literal" && typeof value === "number" && numbers.includes(value))
        ) {
          context.report({
            node,
            messageId: "syntheticTelemetry",
            data: { telemetryField, value: String(value) },
          });
          return;
        }
        for (const nested of collectSingleChildren(child).concat(collectArrayChildren(child))) {
          pending.push(nested);
        }
      }
    };

    return {
      before: () => {
        const option = context.options?.[0];
        telemetryField = option?.telemetryField ?? "";
        identifiers = option?.syntheticIdentifiers ?? [];
        numbers = option?.syntheticNumbers ?? [];
        return telemetryField !== "" && (identifiers.length > 0 || numbers.length > 0);
      },
      Property: (node: AstNode) => {
        if (!node.computed && getPropName(node.key) === telemetryField && isAstNode(node.value)) {
          check(node, node.value);
        }
      },
      VariableDeclarator: (node: AstNode) => {
        if (node.id?.type === "Identifier" && node.id.name === telemetryField) {
          check(node, node.init);
        }
      },
      AssignmentExpression: (node: AstNode) => {
        const left = node.left;
        if (
          (left?.type === "Identifier" && left.name === telemetryField) ||
          (left?.type === "MemberExpression" &&
            !left.computed &&
            getPropName(left.property) === telemetryField)
        ) {
          check(node, node.right);
        }
      },
    };
  },
};
