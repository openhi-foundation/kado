import type { TaskRecord } from "../../../coordinator";
import type { UrgentItem } from "../../../checkins/changes";
import { isWorkingTimeFor } from "../../../checkins/hours";
import type { AssistantContext } from "../../assistant";
import { Refused } from "../../assistant";
import { parseRef } from "../../github";
import { textValue } from "../../../text";
import type { CheckinInput, CheckinServices } from "../input";

const checkHours = async (
  { coordinator, now }: CheckinServices,
  input: CheckinInput,
  { items, person }: { items: UrgentItem[]; person: string },
) => {
  const hours = await coordinator.getOrgSettings(parseRef(items[0].item).owner);

  const timeZone = input.timeZone ? textValue.parse(input.timeZone) : undefined;

  try {
    isWorkingTimeFor(hours, now(), timeZone);
  } catch {
    throw new Refused(`${timeZone} isn't a time zone`);
  }

  if (!isWorkingTimeFor(hours, now(), timeZone)) {
    throw new Refused(
      `it's outside ${person}'s working hours; leave it to the channel line`,
    );
  }
};

const isWaiting = async (
  coordinator: CheckinServices["coordinator"],
  task: TaskRecord,
) =>
  task.waiting
    ? true
    : (await coordinator.activeAssignment(task))?.state === "waiting_for_input";

const checkTask = async (
  { github, coordinator }: CheckinServices,
  c: AssistantContext,
  { taskId, user, person }: { taskId: string; user: string; person: string },
) => {
  const task = await coordinator.getTask(taskId);

  if (!task) {
    throw new Refused(`there's no run ${taskId}`);
  }

  const ctx = task.source.context ?? {};
  github.visibleOwner(c.owners, String(ctx.owner));

  if (!(await isWaiting(coordinator, task))) {
    throw new Refused(`${taskId} isn't waiting on anyone`);
  }

  if (ctx.slackUser !== user) {
    await github.requireRole(
      `${String(ctx.owner)}/${String(ctx.repo)}`,
      person,
      "write",
    );
  }
};

export const recipient = async (
  services: CheckinServices,
  c: AssistantContext,
  {
    input,
    items,
    person,
  }: { input: CheckinInput; items: UrgentItem[]; person: string },
) => {
  const { coordinator } = services;
  await checkHours(services, input, { items, person });

  const who = (await coordinator.slackMentions(c.team, [person])).get(
    person.toLowerCase(),
  );

  if (!who) {
    throw new Refused(`${person} isn't linked to anyone in Slack`);
  }

  let taskId: string | undefined;

  if (input.taskId) {
    taskId = textValue.parse(input.taskId);
    await checkTask(services, c, { taskId, user: who.user, person });
  }

  return { taskId, user: who.user, person, items };
};

export type Recipient = Awaited<ReturnType<typeof recipient>>;
