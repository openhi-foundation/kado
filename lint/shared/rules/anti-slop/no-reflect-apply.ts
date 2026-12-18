import type { CreateOnceRule } from "@oxlint/plugins";
import { reportReflectCall } from "./no-reflect-get.ts";

export const noReflectApplyRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow Reflect.apply; call typed functions directly or model dynamic dispatch behind an interface.",
    },
    messages: {
      reflectApply:
        "Replace `Reflect.apply` with a typed function call. Model dynamic dispatch behind a named interface.",
    },
  },
  createOnce: (context) => ({
    CallExpression: (node) => reportReflectCall(context, node, "apply", "reflectApply"),
  }),
};
