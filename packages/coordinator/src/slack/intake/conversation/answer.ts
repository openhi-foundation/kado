import type { TurnOutcome } from "../../../assistant/turn";
import type { SlackContext } from "../context";
import type { PreparedTurn } from "./turn";
import type { RoutedRequest } from "../start";
import type { SlackAssistant } from "../../integration";
import { slackPost } from "../../../assistant/host";
import { trim } from "../../../assistant/assistant";
import { settleAnswer } from "../../dispatch/conversation";

export type Handoff = Pick<
  Extract<TurnOutcome, { kind: "machine" }>,
  "reason" | "done"
>;

/**
 * A turn answered here in the coordinator: the working line becomes the
 * answer, and the answer joins the conversation as a machine's would.
 * Returns why a machine should answer instead, or nothing once it's
 * answered. A retried event never runs the turn twice: one answered
 * already is left alone, and one cut off partway goes to a machine.
 */
export async function answerHere(
  ctx: SlackContext,
  prepared: PreparedTurn,
  {
    request,
    answer,
  }: { request: RoutedRequest; answer: NonNullable<SlackAssistant["answer"]> },
): Promise<Handoff | undefined> {
  const {
    owner,
    envelope: { deliveryId },
    install: { botToken: token },
  } = request;

  const turnId = `turn:${deliveryId}`;

  if (!(await ctx.coordinator.claimEvent("turn-here", deliveryId))) {
    return retryAnswer(ctx, turnId);
  }

  const outcome = await answer({
    ...answerInput(ctx, prepared, { token, turnId }),
    owner,
  });

  if (outcome.kind === "machine") {
    return outcome;
  }

  if (await ctx.coordinator.claimEvent("answer", turnId)) {
    await settleAnswer(ctx, prepared, outcome.text);
  }

  return undefined;
}

function answerInput(
  ctx: SlackContext,
  { context, history, said, attachments: images }: PreparedTurn,
  { token, turnId }: { token: string; turnId: string },
) {
  return {
    context: {
      ...context,
      assignmentId: turnId,
      post: slackPost(
        ctx.coordinator,
        ctx.api,
        token,
        context.team,
        context.channel,
        async () => context.threadTs,
        context.taskId,
        turnId,
      ),
    },
    messages: trim([...history, said]),
    turnId,
    ...(images.length > 0 && { images }),
  };
}

async function retryAnswer(
  ctx: SlackContext,
  turnId: string,
): Promise<Handoff | undefined> {
  if (!(await ctx.coordinator.claimEvent("answer", turnId))) {
    return undefined;
  }

  await ctx.coordinator.releaseEvent("answer", turnId);

  return { reason: "my answer here was cut off", done: [] };
}
