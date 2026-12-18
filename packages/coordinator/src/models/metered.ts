import type { JsonValue, Usage } from "@kado/protocol";
import { usageOf } from "./pricing";
import type { ChatModel } from "../assistant/model";

/** Why Kado called a model outside a worker's run or a conversation turn. */
export type ModelPurpose = "routing" | "card_rules" | "guard_review";

/**
 * Whose a model call is: the Kado org it serves (any GitHub organization in
 * it) and why it was made. Every such call names both, so none goes
 * uncounted or unattributed.
 */
export interface ModelUse {
  readonly org: string;
  readonly purpose: ModelPurpose;
}

/** A model for one use, or none when the installation has none. */
export type ModelFor = (use: ModelUse) => Promise<ChatModel | undefined>;

/**
 * A model that counts each call's tokens toward its org's spend as the
 * call returns. A failure to count is logged and never fails the call.
 */
export const metered = (
  model: ChatModel,
  use: ModelUse,
  count: (use: ModelUse, usage: Usage) => Promise<void>,
  log: (line: Record<string, JsonValue>) => void = (line) =>
    console.log(JSON.stringify(line)),
): ChatModel => ({
  ...(model.modelId ? { modelId: model.modelId } : {}),
  converse: async (args) => {
    const reply = await model.converse(args);
    if (reply.usage) {
      await count(use, usageOf(model.modelId, reply.usage)).catch(
        (error: unknown) =>
          log({
            msg: "kado.model_spend_failed",
            org: use.org,
            purpose: use.purpose,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    }
    return reply;
  },
});
