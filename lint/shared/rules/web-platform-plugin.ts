import { noDeprecatedDomApisRule } from "./web-platform/no-deprecated-dom-apis.ts";
import { noInsecureOriginCheckRule } from "./web-platform/no-insecure-origin-check.ts";
import { noLegacyBinaryTextEncodingRule } from "./web-platform/no-legacy-binary-text-encoding.ts";
import { noLegacyPostMessageTransferRule } from "./web-platform/no-legacy-post-message-transfer.ts";
import { noUnsafeHtmlSinkRule } from "./web-platform/no-unsafe-html-sink.ts";
import { preferAbortSignalTimeoutRule } from "./web-platform/prefer-abort-signal-timeout.ts";
import { preferPromiseWithResolversRule } from "./web-platform/prefer-promise-with-resolvers.ts";
import { preferReplaceChildrenRule } from "./web-platform/prefer-replace-children.ts";
import { preferUrlCanParseRule } from "./web-platform/prefer-url-can-parse.ts";
import { requireImeSafeEnterSubmitRule } from "./web-platform/require-ime-safe-enter-submit.ts";
import { requireMessagePortStartRule } from "./web-platform/require-message-port-start.ts";

export default {
  meta: { name: "web-platform" },
  rules: {
    "no-legacy-post-message-transfer": noLegacyPostMessageTransferRule,
    "prefer-url-can-parse": preferUrlCanParseRule,
    "prefer-promise-with-resolvers": preferPromiseWithResolversRule,
    "prefer-abort-signal-timeout": preferAbortSignalTimeoutRule,
    "prefer-replace-children": preferReplaceChildrenRule,
    "no-unsafe-html-sink": noUnsafeHtmlSinkRule,
    "no-legacy-binary-text-encoding": noLegacyBinaryTextEncodingRule,
    "no-insecure-origin-check": noInsecureOriginCheckRule,
    "require-ime-safe-enter-submit": requireImeSafeEnterSubmitRule,
    "require-message-port-start": requireMessagePortStartRule,
    "no-deprecated-dom-apis": noDeprecatedDomApisRule,
  },
};
