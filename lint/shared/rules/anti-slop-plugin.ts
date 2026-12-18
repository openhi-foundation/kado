import { noArrayFilterMapRule } from "./anti-slop/no-array-filter-map.ts";
import { noAsNeverInProcessorsRule } from "./anti-slop/no-as-never-in-processors.ts";
import { noChainedTypeAssertionsRule } from "./anti-slop/no-chained-type-assertions.ts";
import { noCodeModeRequireApprovalRule } from "./anti-slop/no-code-mode-require-approval.ts";
import { noConditionalEmptyObjectSpreadRule } from "./anti-slop/no-conditional-empty-object-spread.ts";
import { noCriticalDisableCommentsRule } from "./anti-slop/no-critical-disable-comments.ts";
import { noDuplicateSsotTypesRule } from "./anti-slop/no-duplicate-ssot-types.ts";
import { noHandRolledJsonParsingRule } from "./anti-slop/no-hand-rolled-json-parsing.ts";
import { noHandRolledProcessorInterfacesRule } from "./anti-slop/no-hand-rolled-processor-interfaces.ts";
import { noHandRolledUiCommandDtosRule } from "./anti-slop/no-hand-rolled-ui-command-dtos.ts";
import { noHardcodedAiModelsRule } from "./anti-slop/no-hardcoded-ai-models.ts";
import { noJsonParseCastRule } from "./anti-slop/no-json-parse-cast.ts";
import { noKnownValueWideningRule } from "./anti-slop/no-known-value-widening.ts";
import { noMastraMimicryRule } from "./anti-slop/no-mastra-mimicry.ts";
import { noObjectParametersRule } from "./anti-slop/no-object-parameters.ts";
import { noOfflineHeuristicsRule } from "./anti-slop/no-offline-heuristics.ts";
import { noOpaqueStepWrappersRule } from "./anti-slop/no-opaque-step-wrappers.ts";
import { noReduceAccumulatorCopyRule } from "./anti-slop/no-reduce-accumulator-copy.ts";
import { noReflectApplyRule } from "./anti-slop/no-reflect-apply.ts";
import { noReflectGetRule } from "./anti-slop/no-reflect-get.ts";
import { noReflectionTypeTagsRule } from "./anti-slop/no-reflection-type-tags.ts";
import { noRuntimeTypeofRule } from "./anti-slop/no-runtime-typeof.ts";
import { noScatteredRuntimeConstantsRule } from "./anti-slop/no-scattered-runtime-constants.ts";
import { noStructuralSymbolNamesRule } from "./anti-slop/no-shape-in-symbol-names.ts";
import { noSyntheticUiTelemetryRule } from "./anti-slop/no-synthetic-ui-telemetry.ts";
import { noUnknownInContractsRule } from "./anti-slop/no-unknown-in-contracts.ts";
import { noUnknownParametersRule } from "./anti-slop/no-unknown-parameters.ts";
import { noUnknownReturnsRule } from "./anti-slop/no-unknown-returns.ts";
import { noUnknownTypeAliasesRule } from "./anti-slop/no-unknown-type-aliases.ts";
import { noUnsafeDictionaryTypeRule } from "./anti-slop/no-unsafe-dictionary-type.ts";
import { noUntypedWorkflowSerializerRule } from "./anti-slop/no-untyped-workflow-serializer.ts";
import { noVacuousTypeGuardRule } from "./anti-slop/no-vacuous-type-guard.ts";
import { noWidenThenAssertRule } from "./anti-slop/no-widen-then-assert.ts";
import { noWriteOnlySinkRule } from "./anti-slop/no-write-only-sink.ts";
import { noZCustomDataDtoRule } from "./anti-slop/no-z-custom-data-dto.ts";
import { preferZod4IdiomsRule } from "./anti-slop/prefer-zod4-idioms.ts";
import { requireReadableSpacingRule } from "./anti-slop/require-readable-spacing.ts";
import { requireSafetyCommentForTypeAssertionRule } from "./anti-slop/require-safety-comment-for-type-assertion.ts";
import { requireZodInferredTypesRule } from "./anti-slop/require-zod-inferred-types.ts";

export default {
  meta: { name: "anti-slop" },
  rules: {
    "no-array-filter-map": noArrayFilterMapRule,
    "no-chained-type-assertions": noChainedTypeAssertionsRule,
    "no-conditional-empty-object-spread": noConditionalEmptyObjectSpreadRule,
    "no-known-value-widening": noKnownValueWideningRule,
    "no-object-parameters": noObjectParametersRule,
    "no-reduce-accumulator-copy": noReduceAccumulatorCopyRule,
    "no-reflect-apply": noReflectApplyRule,
    "no-reflect-get": noReflectGetRule,
    "no-shape-in-symbol-names": noStructuralSymbolNamesRule,
    "no-unknown-returns": noUnknownReturnsRule,
    "no-unknown-type-aliases": noUnknownTypeAliasesRule,
    "no-unsafe-dictionary-type": noUnsafeDictionaryTypeRule,
    "require-readable-spacing": requireReadableSpacingRule,
    "require-safety-comment-for-type-assertion": requireSafetyCommentForTypeAssertionRule,
    "no-runtime-typeof": noRuntimeTypeofRule,
    "no-unknown-parameters": noUnknownParametersRule,
    "no-critical-disable-comments": noCriticalDisableCommentsRule,
    "no-reflection-type-tags": noReflectionTypeTagsRule,
    "no-vacuous-type-guard": noVacuousTypeGuardRule,
    "no-write-only-sink": noWriteOnlySinkRule,
    "prefer-zod4-idioms": preferZod4IdiomsRule,
    "no-as-never-in-processors": noAsNeverInProcessorsRule,
    "no-code-mode-require-approval": noCodeModeRequireApprovalRule,
    "no-duplicate-ssot-types": noDuplicateSsotTypesRule,
    "no-hand-rolled-processor-interfaces": noHandRolledProcessorInterfacesRule,
    "no-hand-rolled-ui-command-dtos": noHandRolledUiCommandDtosRule,
    "no-hardcoded-ai-models": noHardcodedAiModelsRule,
    "no-json-parse-cast": noJsonParseCastRule,
    "no-widen-then-assert": noWidenThenAssertRule,
    "no-mastra-mimicry": noMastraMimicryRule,
    "no-synthetic-ui-telemetry": noSyntheticUiTelemetryRule,
    "no-unknown-in-contracts": noUnknownInContractsRule,
    "no-untyped-workflow-serializer": noUntypedWorkflowSerializerRule,
    "no-offline-heuristics": noOfflineHeuristicsRule,
    "no-hand-rolled-json-parsing": noHandRolledJsonParsingRule,
    "no-scattered-runtime-constants": noScatteredRuntimeConstantsRule,
    "no-opaque-step-wrappers": noOpaqueStepWrappersRule,
    "no-z-custom-data-dto": noZCustomDataDtoRule,
    "require-zod-inferred-types": requireZodInferredTypesRule,
  },
};
