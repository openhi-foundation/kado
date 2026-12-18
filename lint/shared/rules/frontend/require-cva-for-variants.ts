import { getNodeIdentifierName, unwrapParens } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

// Detects hand-rolled styling variants that belong in a `cva()` recipe.
// Tuned against a survey of component registries: only string literals whose tokens look like Tailwind utilities count, so
// component-prop token maps (`"default" | "outline"`), icon/label/number maps,
// CSS-variable paint maps, `prop && "one-class"` flags, and `? … : undefined`
// one-offs never fire.

const UTILITY_HINT_RE =
  /(?:^|(?:[^\s:]+:)+|\])(?:bg|text|border|rounded|ring|shadow|font|leading|tracking|underline|flex|inline|grid|gap|items|justify|self|place|col|row|order|w|height|size|min|max|basis|grow|shrink|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|space|divide|absolute|relative|fixed|sticky|inset|top|bottom|left|right|z|opacity|overflow|truncate|whitespace|select|cursor|pointer|outline|appearance|transition|duration|delay|ease|animate|motion|sr|not|has|aria|data|group|peer|even|odd|first|last|nth|hover|focus|active|disabled|enabled|placeholder|before|after|marker|selection|sm|md|lg|xl|2xl|dark|print)(?:-|[[]|:|$)/;

const splitTokens = (value: string): string[] => value.split(/\s+/).filter(Boolean);

const isUtilityToken = (token: string): boolean => UTILITY_HINT_RE.test(token);

// Multi-utility class string, e.g. "border-primary/60 bg-primary/5 text-foreground".
const isClassishMulti = (value: string): boolean => {
  const tokens = splitTokens(value);
  return tokens.length >= 2 && tokens.filter(isUtilityToken).length >= 2;
};

// Also accepts single utility tokens that carry a number/bracket/colon, e.g.
// "lg:col-span-2" or "w-36", while rejecting bare variant-name tokens like
// "outline", "secondary", or "success-light".
const isClassishValue = (value: string): boolean => {
  if (isClassishMulti(value)) {
    return true;
  }
  const tokens = splitTokens(value);
  return tokens.length === 1 && isUtilityToken(tokens[0]) && /[:[\d]/.test(tokens[0]);
};

const stringLiteralValue = (raw: Node | undefined): string | undefined => {
  const node = unwrapParens(raw);
  if (node && node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return undefined;
};

const literalStringProperties = (node: Node): string[] => {
  if (!Array.isArray(node.properties)) {
    return [];
  }
  return node.properties
    .filter((prop) => prop.type === "Property")
    .map((prop) => stringLiteralValue(prop.value as Node | undefined))
    .filter((value): value is string => value !== undefined);
};

// True for map values that are class strings directly, or class bundles like
// `Record<Tone, { fill: string; track: string }>` (gantt BAR_TONES shape).
const isClassishMapValue = (raw: Node | undefined): boolean => {
  const value = unwrapParens(raw);
  if (!value) {
    return false;
  }
  if (value.type === "ObjectExpression") {
    const nested = literalStringProperties(value);
    return nested.some(isClassishMulti) || nested.filter(isClassishValue).length >= 2;
  }
  const str = stringLiteralValue(value);
  return str !== undefined && isClassishValue(str);
};

const unwrapAssertions = (raw: Node | undefined): Node | undefined => {
  let curr = unwrapParens(raw);
  while (curr && (curr.type === "TSAsExpression" || curr.type === "TSSatisfiesExpression")) {
    curr = unwrapParens(curr.expression);
  }
  return curr;
};

type MapCandidate = { name: string; node: Node; hits: number };

const collectTopLevelReturns = (fn: Node): Node[] => {
  const returns: Node[] = [];
  const stack: Node[] = [];
  if (Array.isArray(fn.body)) {
    stack.push(...fn.body);
  } else if (fn.body && typeof fn.body === "object" && fn.body.type) {
    stack.push(fn.body);
  }
  while (stack.length > 0) {
    const curr = stack.pop() as Node;
    if (
      curr.type === "FunctionDeclaration" ||
      curr.type === "FunctionExpression" ||
      curr.type === "ArrowFunctionExpression"
    ) {
      continue;
    }
    if (curr.type === "ReturnStatement") {
      returns.push(curr);
      continue;
    }
    const children: Node[] = [];
    if (Array.isArray(curr.body)) {
      children.push(...curr.body);
    } else if (curr.body && typeof curr.body === "object" && curr.body.type) {
      children.push(curr.body);
    }
    for (const branch of [curr.consequent, curr.alternate]) {
      if (branch && typeof branch === "object" && !Array.isArray(branch) && branch.type) {
        children.push(branch);
      }
      if (Array.isArray(branch)) {
        children.push(...branch);
      }
    }
    for (const child of children) {
      stack.push(child);
    }
  }
  return returns;
};

const isClassishReturnArg = (arg: Node | undefined): boolean => {
  const node = unwrapParens(arg);
  if (!node) {
    return false;
  }
  if (node.type === "ObjectExpression") {
    const values = literalStringProperties(node);
    return values.some(isClassishMulti) || values.filter(isClassishValue).length >= 2;
  }
  const str = stringLiteralValue(node);
  return str !== undefined && isClassishMulti(str);
};

export const requireCvaForVariants = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Tailwind styling variants (class-string maps, ternaries, and if/else helpers) to be expressed as cva() recipes.",
    },
  },
  createOnce: (context: Context) => {
    let mapCandidates: MapCandidate[] = [];
    const indexedNames = new Set<string>();

    const checkClassishTernary = (node: Node) => {
      const consequent = stringLiteralValue(
        Array.isArray(node.consequent) ? undefined : node.consequent,
      );
      const alternate = stringLiteralValue(node.alternate ?? undefined);
      if (consequent === undefined || alternate === undefined) {
        return;
      }
      if (!isClassishMulti(consequent) || !isClassishMulti(alternate)) {
        return;
      }
      const totalTokens = splitTokens(consequent).length + splitTokens(alternate).length;
      if (totalTokens < 5) {
        return;
      }
      context.report({
        node,
        message:
          "Ternary selects between full Tailwind class strings. Move this variant axis into a cva() recipe (variants/compoundVariants); hoisting the ternary into a *Class variable does not fix it.",
      });
    };

    const checkClassishFunction = (node: Node) => {
      const returns = collectTopLevelReturns(node);
      const classish = returns.filter((ret) =>
        isClassishReturnArg(ret.argument as Node | undefined),
      );
      if (classish.length >= 2) {
        context.report({
          node,
          message: `Function returns ${String(classish.length)} hand-rolled class strings by state. Replace with one cva() recipe (e.g. variants: { state: { … } }); renaming the helper or returning template literals does not fix it.`,
        });
      }
    };

    return {
      Program: () => {
        mapCandidates = [];
        indexedNames.clear();
      },
      VariableDeclarator: (node: Node) => {
        const name = getNodeIdentifierName(node.id);
        if (!name) {
          return;
        }
        const init = unwrapAssertions(node.init);
        if (!init || init.type !== "ObjectExpression" || !Array.isArray(init.properties)) {
          return;
        }
        const hits = init.properties.filter((prop) =>
          isClassishMapValue(prop.value as Node | undefined),
        ).length;
        if (hits >= 2) {
          mapCandidates.push({ name, node: init, hits });
        }
      },
      MemberExpression: (node: Node) => {
        if (node.computed) {
          const name = getNodeIdentifierName(node.object);
          if (name) {
            indexedNames.add(name);
          }
        }
      },
      ConditionalExpression: checkClassishTernary,
      FunctionDeclaration: checkClassishFunction,
      FunctionExpression: checkClassishFunction,
      ArrowFunctionExpression: checkClassishFunction,
      "Program:exit": () => {
        for (const candidate of mapCandidates) {
          if (indexedNames.has(candidate.name)) {
            context.report({
              node: candidate.node,
              message: `Variant lookup map "${candidate.name}" holds ${String(candidate.hits)} Tailwind class strings behind computed indexing. Extract it into a cva() recipe (see the *-variants.ts pattern) instead of an object map.`,
            });
          }
        }
      },
    };
  },
};
