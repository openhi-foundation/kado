import type { CreateOnceRule } from "@oxlint/plugins";
import { assertion, binding, unparen } from "./syntax.ts";
import { runtimeFrame, restoresEvidence } from "./type-widening.ts";

export const noWidenThenAssertRule: CreateOnceRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow local const flows that widen a known value before asserting it back to a narrower type.",
    },
    messages: {
      widenThenAssert:
        'Binding "{{name}}" discards type evidence and recreates it with an assertion. Keep the precise type through use.',
    },
  },
  createOnce(context) {
    return {
      "TSAsExpression, TSTypeAssertion"(node) {
        if (!assertion(node)) {
          return;
        }
        const use = unparen(node.expression);
        if (use.type !== "Identifier") {
          return;
        }

        const source = context.sourceCode;
        const definition = binding(source.getScope(use), use.name)?.defs[0];
        const frame = runtimeFrame(use);
        const declaration = definition?.node;
        if (
          declaration?.type !== "VariableDeclarator" ||
          declaration.parent.type !== "VariableDeclaration" ||
          declaration.parent.kind !== "const" ||
          declaration.id.type !== "Identifier" ||
          !declaration.init ||
          declaration.start >= node.start ||
          runtimeFrame(declaration) !== frame
        ) {
          return;
        }

        if (
          restoresEvidence(source, frame, declaration.id, declaration.init, node.typeAnnotation)
        ) {
          context.report({ node, messageId: "widenThenAssert", data: { name: use.name } });
        }
      },
    };
  },
};
