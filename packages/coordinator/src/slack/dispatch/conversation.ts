import { conversationOf, trim } from "../../assistant/assistant";
import type { AssistantContext } from "../../assistant/assistant";
import { proposeNotes } from "../../github/dispatch/notes";
import { spoken } from "../../memory";
import type { AttemptRecord } from "../../coordinator";
import { linkedAfterRun } from "../api";
import type { SlackRun, SlackServices } from "./run";

/** What people see of the agent's summary: its notes go to operators. */
export function shown(attempt: AttemptRecord | undefined) {
  return spoken(attempt?.result?.summary ?? "");
}

export function propose(run: SlackRun) {
  const { memory, github } = run.services;

  return proposeNotes(run, { memory, app: github?.app });
}

function answerText({ record, attempt }: SlackRun) {
  return record.state === "succeeded"
    ? shown(attempt).trim() || "Done."
    : record.state === "canceled"
      ? "Canceled."
      : `I couldn't answer that: ${record.reason ?? "the run failed"}. Try again, or say \`help\` to reach the Kado team.`;
}

export async function answerConversation(run: SlackRun) {
  const { services, assignment } = run;
  const c = assignment.source.context ?? {};
  await settleAnswer(
    services,
    {
      context: {
        team: String(c.team),
        channel: String(c.channel),
        threadTs: String(c.threadTs),
        user: String(c.slackUser),
      },
      placeholderTs: c.placeholderTs ? String(c.placeholderTs) : undefined,
    },
    answerText(run),
  );
}

export async function settleAnswer(
  ctx: Pick<SlackServices, "coordinator" | "replies">,
  {
    context,
    placeholderTs,
  }: {
    context: Pick<AssistantContext, "team" | "channel" | "threadTs" | "user">;
    placeholderTs?: string;
  },
  text: string,
) {
  await ctx.replies.settle(
    context.team,
    context.channel,
    context.threadTs,
    placeholderTs,
    await linkedAfterRun(ctx.coordinator, context.team, text),
  );
  const conversation = conversationOf(context);
  await ctx.coordinator.updateChat(
    conversation,
    (chat) =>
      trim([
        ...(chat?.messages ?? []),
        { role: "assistant", content: [{ text }] },
      ]),
    context.user,
  );
}
