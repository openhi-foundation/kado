import { isWorkingTime, workingDaysSince } from "../../checkins/hours";
import type { Coordinator } from "../../coordinator";
import type { AssistantContext, Tool } from "../assistant";
import { Refused } from "../assistant";
import { parseRef } from "../github";
import { textValue } from "../../text";
import type { CheckinInput, CheckinServices } from "./input";
import { str, object, logins, loginNames } from "./input";
import { followed } from "./access";

export const nudge = (services: CheckinServices): Tool => ({
  spec: {
    name: "nudge",
    description:
      "Comment on an issue or PR to move it along: ask a reviewer for a review, an author for an answer, or someone for a decision. Mentions the people you name. Be brief and kind, like a teammate. Only on boards Kado follows, inside working hours, at most once per item every two working days and a few per check-in.",
    inputSchema: object(
      {
        item: str("owner/repo#number"),
        people: logins("GitHub logins to mention"),
        message: str("the comment, without the mentions"),
      },
      ["item", "people", "message"],
    ),
  },
  run: run.bind(null, services),
});

const checkNudge = async (
  { coordinator, now, NUDGE_EVERY_WORKING_DAYS }: CheckinServices,
  ref: string,
) => {
  const { owner } = parseRef(ref);
  const hours = await coordinator.getOrgSettings(owner);
  const at = now();

  if (!isWorkingTime(hours, at)) {
    throw new Refused(
      `it's outside ${owner}'s working hours; nudge another time`,
    );
  }

  const done = await coordinator.checkins.getItem(ref);

  if (
    done.lastNudgeAt &&
    workingDaysSince(hours, new Date(done.lastNudgeAt), at) <
      NUDGE_EVERY_WORKING_DAYS
  ) {
    throw new Refused(
      `Kado nudged on ${ref} at ${done.lastNudgeAt}; give it ${NUDGE_EVERY_WORKING_DAYS} working days`,
    );
  }
};

const reserveNudge = async (
  { coordinator, NUDGES_PER_CHECKIN }: CheckinServices,
  assignmentId?: string,
) => {
  if (
    assignmentId &&
    !(await coordinator.checkins.takeNudge(assignmentId, NUDGES_PER_CHECKIN))
  ) {
    throw new Refused(
      `that's ${NUDGES_PER_CHECKIN} nudges this time; leave the rest for the next check-in`,
    );
  }
};

const nudgeMessage = (input: CheckinInput) => {
  const people = loginNames.parse(input.people ?? []).filter(Boolean);

  if (!people.length) {
    throw new Refused("name who to nudge");
  }

  const message = textValue.parse(input.message ?? "").trim();

  if (!message) {
    throw new Refused("say what you're asking for");
  }

  return { people, message };
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github, coordinator } = services;
  const ref = String(input.item);
  const { people, message } = nudgeMessage(input);
  const item = await followed(services, c, ref);
  await checkRepository(coordinator, item);
  await checkNudge(services, ref);
  await reserveNudge(services, c.assignmentId);
  const body = `${people.map((p) => `@${p}`).join(" ")} ${message}`;
  await github.issueRequest(
    item.owner,
    item.repo,
    "POST",
    `/issues/${item.number}/comments`,
    { body },
  );
  await coordinator.checkins.noteAction(ref, "nudge", body);

  return { nudged: ref, said: body };
};

const checkRepository = async (
  coordinator: Coordinator,
  item: ReturnType<typeof parseRef>,
) => {
  const repository = await coordinator.getRepository(
    `${item.owner}/${item.repo}`,
  );

  if (repository?.settings.nudges === false) {
    throw new Refused(`${item.owner}/${item.repo} has nudges turned off`);
  }
};
