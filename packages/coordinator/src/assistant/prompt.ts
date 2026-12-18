import type { Coordinator } from "../coordinator";
import type { AssistantContext } from "./assistant";
import type { ChatMessage } from "./model";

import { checkinOverview, checkinPosting } from "./prompts/checkin";
import { surfaceLines } from "./prompts/surface";
import { orgLine } from "./prompts/organization";
import { threadLines } from "./prompts/thread";
import {
  workspaceLines,
  projectLines,
  channelLines,
} from "./prompts/workspace";

const workBoards = (
  context: AssistantContext,
  { followed, named }: Awaited<ReturnType<typeof workspaceLines>>,
) =>
  context.work
    ? [
        "",
        ...workLines(context.work, context.images),
        ...followed.map(
          (b) =>
            `- ${named(b)}: work starts in ${b.settings.ready?.join(" or ") ?? "any column"} (whatever the name sounds like, a card there is ready, not held); labels ${b.settings.issues.labels}, issue type ${b.settings.issues.type}${b.settings.issues.sprint === "current" ? ", current sprint" : ""}.`,
        ),
      ]
    : [];

/**
 * What the assistant is told at the start of every turn: who it is, who it's
 * talking to, what it may touch, and how it works.
 */
export const systemPrompt =
  (
    coordinator: Coordinator,
    today: () => string = () => new Date().toISOString().slice(0, 10),
  ) =>
  async (context: AssistantContext): Promise<string> => {
    const workspace = await workspaceLines(coordinator, context);
    const about = await threadLines(coordinator, context);
    const org = await orgLine(coordinator, context);
    const { intro, guidance } = surfaceLines(context, today);

    return [
      ...intro,
      org,
      ...projectLines(workspace),
      ...about,
      ...workBoards(context, workspace),
      ...channelLines(workspace),
      ...guidance,
    ].join("\n");
  };

/**
 * A plain ask for code work from Slack: Kado takes it like a teammate,
 * through a ticket, so the board and GitHub show the work as it goes.
 */
export const workLines = (
  work: NonNullable<AssistantContext["work"]>,
  images?: number,
): Array<string> =>
  work.issue
    ? [
        `This message asks you to do code work on ${work.repository}#${work.issue}. Start it now with start_work on ${work.repository}#${work.issue} (with pull_request when they want the change on an open PR), then reply with the issue's link and that you're on it. If start_work says the card is waiting for a column, say so and offer to move it.`,
      ]
    : [
        `This message asks you to do code work in ${work.repository}, and there's no ticket for it yet. Take it on now, the way a teammate would:`,
        `1. Open a ticket with create_issue in ${work.repository}: a short, specific title and a body with the request in their words and any context from the conversation${images ? `, and a note that ${images === 1 ? "a screenshot is" : "screenshots are"} in the Slack thread` : ""}. Put it on the repository's board in a column where work may start, following that board's rules below.`,
        "2. Start it with start_work on the new issue. If they asked for the change on an open PR, or said you may make it there, pass that PR as pull_request so it's pushed onto its branch.",
        "3. Reply in one or two lines with the issue's link and that you're on it; the issue's status comment and this thread follow the work from here.",
        "If something stops you, such as a board rule you can't meet, say what and ask; don't start work without the ticket.",
      ];

/**
 * What an agent answering a conversation turn on a machine is told: the
 * same as above, how to use Kado's tools from its shell, the conversation
 * so far, and the message to answer.
 */
export const turnInstructions =
  (coordinator: Coordinator, today?: () => string) =>
  async (
    context: Omit<AssistantContext, "post">,
    history: ReadonlyArray<ChatMessage>,
    text: string,
  ): Promise<string> => {
    const about = await systemPrompt(
      coordinator,
      today,
    )({
      ...context,
      post: async () => undefined,
    });

    const said = history
      .flatMap((m) =>
        m.content.flatMap((b) =>
          "text" in b ? [m.role === "user" ? b.text : `You: ${b.text}`] : [],
        ),
      )
      .slice(-20);

    return [
      about,
      "",
      "Your tools: run `kado-assistant` with no arguments to list them, and `kado-assistant <tool> '<json input>'` to use one. `kado-notes` reads what Kado knows about the organization. They see only this workspace's organizations and what this person can read.",
      "",
      ...(said.length ? ["The conversation so far:", ...said, ""] : []),
      `${context.userName} says: ${text}`,
    ].join("\n");
  };

/** What a check-in says when nothing needed anyone; it isn't posted. */
export const NOTHING_TO_REPORT = "Nothing to report.";

/**
 * What an agent running a scheduled check-in on a board is told: who
 * Kado is, the board, how a good teammate keeps work moving, and the
 * limits it works within.
 */
export const checkinInstructions =
  (coordinator: Coordinator, today?: () => string) =>
  async (
    context: Omit<AssistantContext, "post">,
    board: string,
  ): Promise<string> => {
    const about = await systemPrompt(
      coordinator,
      today,
    )({ ...context, post: async () => undefined });

    return [
      about,
      "",
      "Your tools: run `kado-assistant` with no arguments to list them, and `kado-assistant <tool> '<json input>'` to use one. `kado-notes` reads what Kado knows about the organization and its people.",
      "",
      ...(await checkinOverview(coordinator, board)),
      ...checkinPosting,
      `Your final message is posted in Slack for the team. If nothing changed or nothing needs anyone, your final message is exactly "${NOTHING_TO_REPORT}" and nothing is posted.`,
    ].join("\n");
  };
