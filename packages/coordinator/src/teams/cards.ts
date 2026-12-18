/** Adaptive Cards for what Kado asks of people in Teams. */

export const APPROVE = "kado_approve";
export const REJECT = "kado_reject";
export const DECIDE = "kado_decide";

const card = (body: Array<unknown>, actions: Array<unknown> = []) => ({
  type: "AdaptiveCard",
  $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
  version: "1.4",
  body,
  ...(actions.length ? { actions } : {}),
});

const block = (text: string) => ({ type: "TextBlock", text, wrap: true });

const submit = (
  title: string,
  data: Record<string, unknown>,
  style?: string,
) => ({
  type: "Action.Submit",
  title,
  data,
  ...(style ? { style } : {}),
});

/** A proposal: nothing happens until someone presses Approve. */
export const proposalCard = (id: string, summary: string) =>
  card(
    [block(summary)],
    [
      submit("Approve", { kado: APPROVE, id }, "positive"),
      submit("Reject", { kado: REJECT, id }, "destructive"),
    ],
  );

/** A workflow run waiting at a decision, one button per outcome. */
export const decisionCard = (
  key: string,
  summary: string,
  outcomes: ReadonlyArray<string>,
) =>
  card(
    [block(summary)],
    outcomes.map((outcome) => submit(outcome, { kado: DECIDE, key, outcome })),
  );

/** A check-in or a worker's question: plain text people answer by replying. */
export const noticeCard = (title: string, text: string) =>
  card([{ ...block(title), weight: "Bolder" }, block(text)]);

/** What a pressed button submitted, if it's one of Kado's. */
export type CardAction =
  | { readonly kind: "approve"; readonly id: string }
  | { readonly kind: "reject"; readonly id: string }
  | {
      readonly kind: "decide";
      readonly key: string;
      readonly outcome: string;
    };

/** A card field is a short, non-empty string; anything else isn't ours. */
const field = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200;

export const actionOf = (value: unknown): CardAction | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if ((v.kado === APPROVE || v.kado === REJECT) && field(v.id)) {
    return v.kado === APPROVE
      ? { kind: "approve", id: v.id }
      : { kind: "reject", id: v.id };
  }
  if (v.kado === DECIDE && field(v.key) && field(v.outcome)) {
    return { kind: "decide", key: v.key, outcome: v.outcome };
  }
  return undefined;
};
