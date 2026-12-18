/** One inbound message or button press, normalized from any surface. */
export type SurfaceName = "github" | "slack" | "teams";

/** What a pressed button or card submitted. */
export type TurnAction =
  | { readonly kind: "approve"; readonly id: string }
  | { readonly kind: "reject"; readonly id: string }
  | { readonly kind: "cancel" }
  | { readonly kind: "pick"; readonly key: string; readonly option: string };

export interface ConversationTurn {
  readonly surface: SurfaceName;
  /** The thread, issue or chat this belongs to, as the surface names it. */
  readonly conversation: string;
  readonly sender: {
    /** The person's login on the code host; absent when not linked. */
    readonly login?: string;
    /** Whether the surface's own check lets them direct Kado at all. */
    readonly member: boolean;
  };
  /** The message with Kado's own mention taken out; empty for a button. */
  readonly text: string;
  /** Kado was named in the message. */
  readonly mentionsKado: boolean;
  /** A place where everything said is for Kado: a DM, a chat, a direct task. */
  readonly direct: boolean;
  /** A thread Kado already follows, where plain replies may be for it. */
  readonly followed: boolean;
  readonly action?: TurnAction;
  /** When the sender said it, for judging a late answer. */
  readonly at?: string;
}
