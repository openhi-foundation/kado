import { checkinInstructions } from "../assistant/prompt";
import { boardName, type Coordinator } from "../coordinator";
import { checkinSlot } from "./hours";

/** Where a conversation runs when it isn't about one repository. */
const CONVERSATION_REPO = "_conversation";

/**
 * Start a check-in on every board that asks for one and is due: one per
 * board per slot of its organization's working hours, on the organization's
 * own machines. Boards with nowhere to post, no machines, or a workspace
 * that no longer directs their organization are skipped. Run by the
 * scheduled backstop every minute. Returns how many started.
 */
export const startCheckins = async (
  coordinator: Coordinator,
  now: Date = new Date(),
  log: (line: Record<string, unknown>) => void = (line) =>
    console.log(JSON.stringify(line)),
): Promise<number> => {
  let started = 0;
  for (const record of await coordinator.listBoards()) {
    const checkin = record.settings.checkin;
    if (!checkin?.enabled) continue;
    const board = record.board;
    const owner = board.split("/")[0].toLowerCase();
    const slot = checkinSlot(await coordinator.getOrgSettings(owner), now);
    if (!slot) continue;
    const workspace = await coordinator.getSlackWorkspace(checkin.team);
    if (!workspace?.owners.includes(owner)) continue;
    // AI only on the organization's own machines.
    const runtime = await coordinator.runtimeFor([owner]);
    if (!runtime) continue;
    // Once per slot, before the work of building it.
    if (!(await coordinator.claimEvent("checkin", `${board}@${slot}`))) {
      continue;
    }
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
      source: {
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
      },
      title: `Check-in on ${boardName(record)}`,
      instructions: await checkinInstructions(coordinator)(context, board),
      repository: `${runtime.owner}/${CONVERSATION_REPO}`,
      tier: "standard",
    });
    log({ msg: "kado.checkin_started", board, slot, runtime: runtime.kind });
    started++;
  }
  return started;
};
