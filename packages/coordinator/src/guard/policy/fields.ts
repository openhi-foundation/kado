import { z } from "zod";
import type { HeldSend } from "../../substrate/types/guard";

export type Fields = Extract<HeldSend, { kind: "tool" }>["input"];

/** Only primitive strings are posted text. Do not coerce other fields. */
export const postedText = z.string().optional();

export const textParts = (values: ReadonlyArray<Fields[string]>) =>
  values.flatMap((value) => postedText.safeParse(value).data ?? []);

const frameText = (frame: Fields | null) =>
  frame ? textParts([frame.name, frame.html]) : [];

/** The text an action posts, which people read. */
export const contentOf = (input: Fields): string => {
  const parts = textParts(
    ["title", "body", "feedback", "text", "message", "prompt", "edit"].map(
      (name) => input[name],
    ),
  );

  // A figma_write call carries its text in each frame.
  if (Array.isArray(input.frames)) {
    input.frames.forEach((frame: Fields | null) => {
      parts.push(...frameText(frame));
    });
  }

  parts.push(...textParts([input.page]));

  return parts.join("\n");
};
