import { conversationOf } from "../../assistant/assistant";
import { NOTHING_TO_REPORT } from "../../assistant/prompt";
import { fitCheckin } from "../../checkins/changes";
import {
  boardRepository,
  workspaceRepositories,
  linkedAfterRun,
  shortenRefLabels,
} from "../api";
import type { SlackRun, SlackServices } from "./run";
import { shown } from "./conversation";

export function checkinDetails(assignment: SlackRun["assignment"]) {
  const c = assignment.source.context ?? {};
  const team = String(c.team);
  const channel = String(c.channel);
  const board = String(c.checkinName ?? c.checkin);

  return {
    team,
    channel,
    board,
    checkin: String(c.checkin),
    slackUser: String(c.slackUser),
    assignment,
  };
}

type CheckinPost = ReturnType<typeof checkinDetails>;

export function checkinText(
  record: SlackRun["record"],
  attempt: SlackRun["attempt"],
) {
  const text = record.state === "succeeded" ? shown(attempt).trim() : "";

  const quiet =
    !text ||
    text.replaceAll(/[*_`.\s]/g, "").toLowerCase() ===
      NOTHING_TO_REPORT.replaceAll(/[.\s]/g, "").toLowerCase();

  return quiet ? "" : text;
}

export async function quietCheckin(
  services: SlackServices,
  { team, channel, board, assignment }: CheckinPost,
  record: SlackRun["record"],
) {
  // A check-in that ran has said what it had to; keep what it found.
  if (record.state === "succeeded") {
    await services.coordinator.checkins.commitReports(assignment.assignmentId);
  }

  // Its thread, if it opened one for a proposal, says what it found.
  const opened = (await services.coordinator.getTask(assignment.taskId))
    ?.checkinTs;

  if (opened && record.state === "succeeded") {
    await services.replies.checkinSummary(
      assignment.taskId,
      team,
      channel,
      board,
      `Checked in on ${board}.`,
    );
  }
}

async function checkinRepository(
  services: SlackServices,
  checkin: string,
  repositories: readonly string[],
) {
  const [boardOwner] = checkin.split("/");

  const own = boardOwner
    ? repositories.filter(
        (r) => r.split("/")[0].toLowerCase() === boardOwner.toLowerCase(),
      )
    : [];

  return own.length === 1
    ? own[0]
    : own.length === 0
      ? await boardRepository(services.coordinator, checkin)
      : undefined;
}

async function checkinLinks(services: SlackServices, details: CheckinPost) {
  const { team } = details;
  const repositories = await workspaceRepositories(services.coordinator, team);

  const repository = await checkinRepository(
    services,
    details.checkin,
    repositories,
  );

  return async (value: string) =>
    shortenRefLabels(
      await linkedAfterRun(
        services.coordinator,
        team,
        value,
        repository,
        undefined,
        repositories,
      ),
    );
}

export async function postCheckin(
  services: SlackServices,
  details: CheckinPost,
  text: string,
) {
  const { team, channel, board, assignment } = details;
  // A few lines at the top; the detail goes in a reply under it.
  const { post, thread } = fitCheckin(text);
  const link = await checkinLinks(services, details);

  const threadTs = await services.replies.checkinSummary(
    assignment.taskId,
    team,
    channel,
    board,
    await link(post),
  );

  if (thread) {
    await services.replies.say(team, channel, threadTs, await link(thread));
  }

  // Posted: what it found is now what the board last reported.
  await services.coordinator.checkins.putThread(team, channel, threadTs);
  await services.coordinator.checkins.commitReports(assignment.assignmentId);
  await services.coordinator.putChat(
    conversationOf({ team, channel, threadTs }),
    [
      {
        role: "user",
        content: [{ text: `(Kado's scheduled check-in on ${board})` }],
      },
      { role: "assistant", content: [{ text }] },
    ],
    details.slackUser,
  );
}
