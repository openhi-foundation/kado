import type { BoardRecord } from "../substrate/types/boards";
import type { CreateTaskInput } from "../substrate/types/task";
import { checkinInstructions } from "../assistant/prompt";
import { writeEvent } from "../substrate/utils/log";
import type { EventLogger } from "../substrate/utils/log";
import { boardName } from "../substrate/utils/source";
import { orgOf } from "../substrate/utils/strings";
import { checkinSlot } from "./hours";

/** Where a conversation runs when it isn't about one repository. */
const CONVERSATION_REPO = "_conversation";

type CheckinCoordinator = Parameters<typeof checkinInstructions>[0];

const checkinDue = async (
  coordinator: CheckinCoordinator,
  record: BoardRecord,
  now: Date,
) => {
  const checkin = record.settings.checkin;

  if (!checkin?.enabled) {
    return undefined;
  }

  const board = record.board;
  const owner = orgOf(board);
  const slot = checkinSlot(await coordinator.getOrgSettings(owner), now);

  if (!slot) {
    return undefined;
  }

  return { checkin, board, owner, slot };
};

const claimCheckin = async (
  coordinator: CheckinCoordinator,
  due: NonNullable<Awaited<ReturnType<typeof checkinDue>>>,
) => {
  const { owner, board, slot } = due;
  const workspace = await coordinator.getSlackWorkspace(due.checkin.team);

  if (!workspace?.owners.includes(owner)) {
    return undefined;
  }

  // AI only on the organization's own machines.
  const runtime = await coordinator.runtimeFor([owner]);

  if (!runtime) {
    return undefined;
  }

  // Once per slot, before the work of building it.
  if (!(await coordinator.claimEvent("checkin", `${board}@${slot}`))) {
    return undefined;
  }

  return { ...due, workspace, runtime };
};

const checkinSource = (
  record: BoardRecord,
  {
    board,
    checkin,
    owner,
    slot,
  }: NonNullable<Awaited<ReturnType<typeof claimCheckin>>>,
): CreateTaskInput["source"] => ({
  kind: "slack",
  deliveryId: `checkin:${board}@${slot}`,
  context: {
    team: checkin.team,
    channel: checkin.channel,
    threadTs: "checkin",
    slackUser: "kado",
    userName: "Kado",
    owner,
    repo: CONVERSATION_REPO,
    checkin: board,
    checkinName: boardName(record),
    checkinSlot: slot,
  },
});

const startBoardCheckin = async (
  coordinator: CheckinCoordinator,
  record: BoardRecord,
  now: Date,
) => {
  const due = await checkinDue(coordinator, record, now);

  if (!due) {
    return undefined;
  }

  const claimed = await claimCheckin(coordinator, due);

  if (!claimed) {
    return undefined;
  }

  const { checkin, board, slot, workspace, runtime } = claimed;

  const context = {
    team: checkin.team,
    channel: checkin.channel,
    threadTs: "checkin",
    user: "kado",
    userName: "Kado",
    owners: workspace.owners,
    workspaceName: workspace.name,
    checkin: board,
  };

  await coordinator.createTask({
    kind: "converse",
    source: checkinSource(record, claimed),
    title: `Check-in on ${boardName(record)}`,
    instructions: await checkinInstructions(coordinator)(context, board),
    repository: `${runtime.owner}/${CONVERSATION_REPO}`,
    tier: "medium",
  });

  return { msg: "kado.checkin_started", board, slot, runtime: runtime.kind };
};

/**
 * Start a check-in on every board that asks for one and is due: one per
 * board per slot of its organization's working hours, on the organization's
 * own machines. Boards with nowhere to post, no machines, or a workspace
 * that no longer directs their organization are skipped. Run by the
 * scheduled backstop every minute. Returns how many started.
 */
export const startCheckins = async (
  coordinator: CheckinCoordinator,
  now: Date = new Date(),
  log?: EventLogger,
): Promise<number> => {
  let started = 0;

  const start = async (record: BoardRecord) => {
    const event = await startBoardCheckin(coordinator, record, now);

    if (event) {
      writeEvent(event, log);
      started++;
    }
  };

  for (const record of await coordinator.listBoards()) {
    await start(record);
  }

  return started;
};
