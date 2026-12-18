import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { getMemberPropName, unwrapNode } from "./ast-helpers.ts";

const STRING_MATCH_METHODS = new Set(["startsWith", "includes", "endsWith", "match", "search"]);

export const noInsecureOriginCheckRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow startsWith/includes/endsWith/regex validation on .origin properties.",
    },
    messages: {
      insecureOriginCheck:
        "Never validate `.origin` with `startsWith`/`includes`/`endsWith`/regex (bypassable via subdomain/suffix spoofing like `https://trusted.example.evil.tld` and `'null'` opaque origins); reject `'null'` and compare exact normalized origins or use `Origin.from(event).isSameOrigin(...)` (MDN MessageEvent.origin).",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      const callee = unwrapNode(node.callee);
      if (!callee || callee.type !== "MemberExpression") {
        return;
      }
      const method = getMemberPropName(callee);
      if (!method) {
        return;
      }

      if (
        STRING_MATCH_METHODS.has(method) &&
        getMemberPropName(unwrapNode(callee.object)) === "origin"
      ) {
        context.report({ node, messageId: "insecureOriginCheck" });
        return;
      }

      const args = node.arguments ?? [];
      if (
        method === "test" &&
        args.length === 1 &&
        getMemberPropName(unwrapNode(args[0])) === "origin"
      ) {
        context.report({ node, messageId: "insecureOriginCheck" });
      }
    },
  }),
};
