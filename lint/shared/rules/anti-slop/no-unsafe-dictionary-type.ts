import type { CreateOnceRule, ESTree } from "@oxlint/plugins";
import { localType, unwrapType } from "./syntax.ts";

const opaqueTypes = new Map([
  ["TSAnyKeyword", "any"],
  ["TSObjectKeyword", "object"],
  ["TSUnknownKeyword", "unknown"],
]);

function unsafeValue(root: ESTree.TSType): string | undefined {
  const pending = [{ type: root, union: false }];
  const seen = new Set<ESTree.Node>();
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const type = unwrapType(entry.type);
    if (seen.has(type)) {
      continue;
    }
    seen.add(type);
    const opaque =
      type.type === "TSTypeLiteral" && type.members.length === 0
        ? "empty-object"
        : opaqueTypes.get(type.type);
    if (opaque) {
      return entry.union ? "union" : opaque;
    }
    if (type.type === "TSUnionType") {
      for (const member of type.types) {
        pending.push({ type: member, union: true });
      }
    } else if (type.type === "TSTypeReference") {
      const target = localType(type);
      if (target) {
        pending.push({ ...entry, type: target });
      }
    }
  }
  return undefined;
}

function isConstraint(root: ESTree.Node): boolean {
  for (let node = root, parent = node.parent; parent; node = parent, parent = parent.parent) {
    if (parent.type === "TSTypeParameter") {
      return parent.constraint === node;
    }
  }
  return false;
}

function isAliasBody(root: ESTree.Node): boolean {
  for (let node = root, parent = node.parent; parent; node = parent, parent = parent.parent) {
    if (parent.type === "TSTypeAliasDeclaration") {
      return parent.typeAnnotation === node;
    }
  }
  return false;
}

function dictionaryValue(root: ESTree.TSType): string | undefined {
  const seen = new Set<ESTree.Node>();
  let type: ESTree.TSType | undefined = root;
  while (type && !seen.has(type)) {
    seen.add(type);
    const node = unwrapType(type);
    if (node.type === "TSTypeLiteral") {
      for (const member of node.members) {
        if (member.type === "TSIndexSignature") {
          const value = unsafeValue(member.typeAnnotation.typeAnnotation);
          if (value) {
            return value;
          }
        }
      }
      return undefined;
    }
    if (node.type !== "TSTypeReference") {
      return undefined;
    }
    if (node.typeName.type === "Identifier" && node.typeName.name === "Record") {
      const value = node.typeArguments?.params[1];
      return value && unsafeValue(value);
    }
    type = localType(node);
  }
  return undefined;
}

export const noUnsafeDictionaryTypeRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow object-dictionary contracts whose direct value type is unknown, any, object, {}, or a union/alias containing one of those escape hatches.",
    },
    messages: {
      unsafeDictionary:
        "This dictionary's {{value}} value type gives callers no concrete value contract. Use an owner/schema-derived value type; parse external payloads before insertion.",
    },
  },
  createOnce(context) {
    const check = (node: ESTree.Node, value: string | undefined): void => {
      if (value && !isConstraint(node)) {
        context.report({ node, messageId: "unsafeDictionary", data: { value } });
      }
    };
    return {
      TSTypeReference(node) {
        if (
          (node.typeName.type === "Identifier" && node.typeName.name === "Record") ||
          isAliasBody(node)
        ) {
          check(node, dictionaryValue(node));
        }
      },
      TSTypeLiteral: (node) => check(node, dictionaryValue(node)),
      TSIndexSignature(node) {
        if (node.parent.type !== "TSTypeLiteral") {
          check(node, unsafeValue(node.typeAnnotation.typeAnnotation));
        }
      },
      TSMappedType(node) {
        if (node.typeAnnotation) {
          check(node, unsafeValue(node.typeAnnotation));
        }
      },
    };
  },
};
