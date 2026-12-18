import { noBooleanSoupState } from "./frontend/no-boolean-soup-state.ts";
import { noClientServerImport } from "./frontend/no-client-server-import.ts";
import { noComplexConditionalClassnames } from "./frontend/no-complex-conditional-classnames.ts";
import { noConditionalComponentFamily } from "./frontend/no-conditional-component-family.ts";
import { noEntityPropDrilling } from "./frontend/no-entity-prop-drilling.ts";
import { noFatRouteView } from "./frontend/no-fat-route-view.ts";
import { noHardcodedHexColors } from "./frontend/no-hardcoded-hex-colors.ts";
import { noJsxBranchLadder } from "./frontend/no-jsx-branch-ladder.ts";
import { noManualDarkColors } from "./frontend/no-manual-dark-colors.ts";
import { noMultiFlagStatePatch } from "./frontend/no-multi-flag-state-patch.ts";
import { noNestedJsxTernary } from "./frontend/no-nested-jsx-ternary.ts";
import { noRadixImports } from "./frontend/no-radix-imports.ts";
import { noRawTailwindColors } from "./frontend/no-raw-tailwind-colors.ts";
import { noSharedUiCrossImports } from "./frontend/no-shared-ui-cross-imports.ts";
import { noShellPropExplosion } from "./frontend/no-shell-prop-explosion.ts";
import { noSpaceXy } from "./frontend/no-space-xy.ts";
import { noTernaryDerivedState } from "./frontend/no-ternary-derived-state.ts";
import { preferSizeShorthand } from "./frontend/prefer-size-shorthand.ts";
import { requireCvaForVariants } from "./frontend/require-cva-for-variants.ts";
import { requireJsonRenderViews } from "./frontend/require-json-render-views.ts";

export default {
  meta: { name: "frontend" },
  rules: {
    "no-hardcoded-hex-colors": noHardcodedHexColors,
    "no-raw-tailwind-colors": noRawTailwindColors,
    "no-manual-dark-colors": noManualDarkColors,
    "no-space-xy": noSpaceXy,
    "prefer-size-shorthand": preferSizeShorthand,
    "no-radix-imports": noRadixImports,
    "no-complex-conditional-classnames": noComplexConditionalClassnames,
    "no-nested-jsx-ternary": noNestedJsxTernary,
    "no-ternary-derived-state": noTernaryDerivedState,
    "no-jsx-branch-ladder": noJsxBranchLadder,
    "no-conditional-component-family": noConditionalComponentFamily,
    "no-boolean-soup-state": noBooleanSoupState,
    "no-multi-flag-state-patch": noMultiFlagStatePatch,
    "no-entity-prop-drilling": noEntityPropDrilling,
    "no-shared-ui-cross-imports": noSharedUiCrossImports,
    "no-client-server-import": noClientServerImport,
    "no-fat-route-view": noFatRouteView,
    "no-shell-prop-explosion": noShellPropExplosion,
    "require-cva-for-variants": requireCvaForVariants,
    "require-json-render-views": requireJsonRenderViews,
  },
};
