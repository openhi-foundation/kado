import {
  dmText,
  DECISION_PROMPT,
  promptDetail,
} from "../../../checkins/changes";
import type { Coordinator } from "../../../coordinator";
import type { AssistantContext } from "../../assistant";
import { conversationOf, Refused, trim } from "../../assistant";
import {
  forSlack,
  refsToFix,
  unlinkedMessage,
  workspaceRepositories,
} from "../../../slack/api";
import type { CheckinServices } from "../input";
import type { Recipient } from "./recipient";

const recordDm = async (
  coordinator: Coordinator,
  c: AssistantContext,
  {
    channel,
    text,
    user,
    taskId,
  }: Recipient & { channel: string; text: string },
) => {
  // Saved as a chat, so a reply carries the DM's context; and as the
  // latest DM, so the reply reaches a run waiting on them.
  const conversation = conversationOf({
    team: c.team,
    channel,
    threadTs: "dm",
  });

  await coordinator.updateChat(
    conversation,
    (chat) =>
      trim([
        ...(chat?.messages ?? []),
        {
          role: "user",
          content: [{ text: "(Kado's urgent check-in DM)" }],
        },
        { role: "assistant", content: [{ text }] },
      ]),
    user,
  );
  await coordinator.checkins.putUrgentDm(c.team, user, {
    channel,
    ...(taskId && { taskId }),
  });
};

const recordPrompts = async (
  coordinator: Coordinator,
  c: AssistantContext,
  { user, items }: Recipient,
) => {
  await coordinator.checkins.addAsks(
    c.team,
    user,
    items.map((i) => i.item),
  );

  for (const i of items) {
    await coordinator.checkins.noteAction(
      i.item,
      DECISION_PROMPT,
      promptDetail(c.assignmentId, i.ask),
    );
  }
};

const renderDm = async (
  coordinator: Coordinator,
  c: AssistantContext,
  { items, person }: Recipient,
) => {
  const text = forSlack(dmText(items), new Map(), {
    repositories: await workspaceRepositories(coordinator, c.team),
  });

  const unlinked = refsToFix(`dm:${c.team}:${person}`, text);

  if (unlinked.length) {
    throw new Refused(unlinkedMessage(unlinked));
  }

  return text;
};

export const sendUrgent = async (
  coordinator: Coordinator,
  c: AssistantContext,
  to: Recipient & Required<Pick<CheckinServices["deps"], "direct">>,
) => {
  const { direct, person, user } = to;
  const duplicate = `${person} has had a DM this check-in; one DM carries all their urgent items`;

  const text = await renderDm(coordinator, c, to);

  if (
    c.assignmentId &&
    (await coordinator.checkins.hasDm(c.assignmentId, person))
  ) {
    throw new Refused(duplicate);
  }

  const channel = await direct(c.team, user, text);

  // Claimed once it went out, so a failed send can be retried.
  if (
    c.assignmentId &&
    !(await coordinator.checkins.takeDm(c.assignmentId, person))
  ) {
    throw new Refused(duplicate);
  }

  await recordDm(coordinator, c, { ...to, channel, text });
  await recordPrompts(coordinator, c, to);
};
