import { SLACK_SOURCE } from "../context";
import type { SlackRequest } from "../identify";
import type { AssistantContext } from "../../../assistant/assistant";
import { displayName } from "../membership";
import type { SlackContext } from "../context";
import type { RoutedRequest } from "../start";
import { imagesOf } from "./channel";
import type { SkippedFile } from "../../../attachments";
import { recordMessage } from "./history";
import type { SlackAssistant } from "../../integration";
import type { CreateTaskInput } from "../../../coordinator";
import type { Handoff } from "./answer";
import { answerHere } from "./answer";
import { requestedAgent } from "../../../github/integration";

/** Conversation turns carry their organization in a repository name no repository has. */
export const CONVERSATION_REPO = "_conversation";

function locationOf(
  { event, team, user, direct, login, threadTask, thread }: SlackRequest,
  work?: AssistantContext["work"],
) {
  return {
    team,
    channel: event.channel,
    // A DM is one conversation; elsewhere each thread is one.
    threadTs: direct && !event.thread_ts ? "dm" : thread.threadTs,
    messageTs: event.ts,
    user: user.id,
    userName: displayName(user),
    login,
    ...(threadTask && { taskId: threadTask.taskId }),
    ...(work && { work }),
  };
}

export type Where = ReturnType<typeof locationOf>;

async function prepareTurn(
  ctx: SlackContext,
  request: RoutedRequest,
  where: Where,
) {
  const { workspace, routed } = request;
  const images = await imagesOf(ctx, request, where);
  const skipped: Array<SkippedFile> = [];

  const attachments = await ctx.coordinator.keepImages(
    images,
    (entry) => ctx.log(entry),
    skipped,
  );

  const { history, said } = await recordMessage(ctx, where, request);

  // A reaction when the router picked one that fits; the working line
  // always.
  if (routed.reaction) {
    await ctx.replies.react(
      where.team,
      where.channel,
      where.messageTs,
      routed.reaction,
    );
  }

  const placeholderTs = await ctx.replies.working(
    where.team,
    where.channel,
    where.messageTs,
    where.threadTs,
  );

  const context = {
    ...where,
    owners: workspace.owners,
    workspaceName: workspace.name,
    ...(attachments.length > 0 && { images: attachments.length }),
    ...(skipped.length > 0 && { skippedFiles: skipped }),
  };

  return { where, history, said, attachments, context, placeholderTs };
}

export type PreparedTurn = Awaited<ReturnType<typeof prepareTurn>>;

/**
 * A conversation turn: an agent on the workspace's machines answers it.
 * Kado shows it's thinking right away; the answer comes back through
 * delivery when the run finishes.
 */
export async function turn(
  ctx: SlackContext,
  request: RoutedRequest,
  { helper, work }: { helper: SlackAssistant; work?: AssistantContext["work"] },
): Promise<CreateTaskInput | undefined> {
  const prepared = await prepareTurn(ctx, request, locationOf(request, work));
  const { context, history } = prepared;
  let handoff: Handoff | undefined;

  // Kado's own tools are enough: answer here, in seconds, and hand the
  // turn to a machine only if it turns out to need one.
  if (helper.answer && !request.routed.machine && request.install.botToken) {
    handoff = await answerHere(ctx, prepared, {
      request,
      answer: helper.answer.bind(helper),
    });

    if (!handoff) {
      return undefined;
    }
  }

  const instructions = await helper.instructions(
    context,
    history,
    request.text,
  );

  return conversationTask(request, prepared, { instructions, handoff });
}

function conversationTask(
  { owner, envelope, text, routed }: RoutedRequest,
  { where, placeholderTs, attachments }: PreparedTurn,
  { instructions, handoff }: { instructions: string; handoff?: Handoff },
): CreateTaskInput {
  return {
    kind: "converse",
    source: {
      kind: SLACK_SOURCE,
      deliveryId: envelope.deliveryId,
      context: machineContext(where, owner, { placeholderTs, handoff }),
    },
    title: text.split("\n")[0].slice(0, 80) || "Conversation",
    instructions: handoff
      ? [instructions, "", ...handedOff(handoff)].join("\n")
      : instructions,
    repository: `${owner}/${CONVERSATION_REPO}`,
    agentProfile: requestedAgent(text),
    tier: routed.tier,
    ...(routed.model && { model: routed.model }),
    ...(attachments.length > 0 && { attachments }),
  };
}

function machineContext(
  where: Where,
  owner: string,
  { placeholderTs, handoff }: { placeholderTs?: string; handoff?: Handoff },
) {
  return {
    team: where.team,
    channel: where.channel,
    threadTs: where.threadTs,
    messageTs: where.messageTs,
    slackUser: where.user,
    userName: where.userName,
    ...(where.login && { requestedBy: where.login }),
    ...(where.taskId && { aboutTask: where.taskId }),
    owner,
    repo: CONVERSATION_REPO,
    ...(placeholderTs && { placeholderTs }),
    ...(handoff && { machineReason: handoff.reason }),
  };
}

/** What a machine is told about a turn Kado started without one. */
const handedOff = (handoff: Handoff): Array<string> => [
  `Kado started on this message without a machine and handed it to you because ${handoff.reason}.`,
  ...(handoff.done.length
    ? [
        "It already made these tool calls; don't repeat what they did:",
        ...handoff.done.map((call) => `- ${call}`),
      ]
    : []),
];
