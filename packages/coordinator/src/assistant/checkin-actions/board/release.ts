import { parseBlockedBy, readyToRelease } from "../../../checkins/pm";
import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import type { AssistantGitHub } from "../../github";
import { parseRef } from "../../github";
import type { CheckinInput, CheckinServices } from "../input";
import { str, BOARD, object } from "../input";
import { followed, findBoard, findBoardCard } from "../access";

export const pmRelease = (services: CheckinServices): Tool => ({
  spec: {
    name: "pm_release",
    description:
      "Check-ins only, as the PM: move a card out of the Fridge once everything it is blocked by has landed. Only a card in the Fridge column moves, and never to Done or the testing column. What it waits on is read from the card's own blocked-by links on GitHub (an issue closed as completed, or a PR merged); nothing moves unless there are links and all have landed. Logged on the item.",
    inputSchema: object(
      {
        board: str(BOARD),
        item: str("owner/repo#number of the card"),
        to: str("the column to release it to, such as Ready or Backlog"),
      },
      ["board", "item", "to"],
    ),
  },
  run: run.bind(null, services),
});

/** The column Kado never works in, where cards wait on something else. */
const FRIDGE = "fridge";

const checkColumn = (to: string, testing?: string) => {
  if (
    to.toLowerCase() === FRIDGE ||
    /^(done|closed)$/i.test(to.trim()) ||
    (testing && to.toLowerCase() === testing.toLowerCase())
  ) {
    throw new Refused(
      `a release never goes to ${to}; pick a column work starts from`,
    );
  }
};

const releaseTarget = async (
  { github, coordinator }: CheckinServices,
  ref: string,
  board: string,
) => {
  const card = await findBoardCard(github, board, ref);

  const column = Object.values(card?.columns ?? {}).find(
    (v) => v.toLowerCase() === FRIDGE,
  );

  if (!card || !column) {
    throw new Refused(`${ref} isn't in the ${FRIDGE} on ${board}`);
  }

  const record = await findBoard(coordinator, board);

  return { record, card, column };
};

const landedLinks = async (
  github: AssistantGitHub,
  ref: string,
  column: string,
) => {
  // What the card waits on is what GitHub says blocks it.
  const { owner, repo, number } = parseRef(ref);

  const { refs: waits, landed } = parseBlockedBy(
    await github.issueRequest(
      owner,
      repo,
      "GET",
      `/issues/${number}/dependencies/blocked_by?per_page=100`,
    ),
    `${owner}/${repo}`,
  );

  if (!waits.length) {
    throw new Refused(`${ref} has no blocked-by links to release on`);
  }

  if (!readyToRelease({ column, waitsOn: waits }, FRIDGE, landed)) {
    const open = waits.filter((w) => !landed.has(w));
    throw new Refused(`${ref} still waits on ${open.join(", ")}`);
  }

  return waits;
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github, coordinator } = services;

  if (!c.checkin) {
    throw new Refused("only a check-in releases cards");
  }

  const { board, ref, to, item, record, card, waits } = await checkRelease(
    services,
    input,
    c,
  );

  const project = await github.project(board);
  const query = await github.boardQuery(board, item.owner);
  await github.setColumn(
    query,
    project,
    card.itemId,
    record?.settings.field ?? "Status",
    to,
  );
  await coordinator.checkins.noteAction(
    ref,
    "release",
    `to ${to}: ${waits.join(", ")} landed`,
  );

  return { released: ref, to, landed: waits };
};

const checkRelease = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github } = services;
  const board = String(input.board);
  const ref = String(input.item);
  const to = String(input.to);
  github.visibleOwner(c.owners, board.split("/")[0]);
  const item = await followed(services, c, ref);
  const { record, card, column } = await releaseTarget(services, ref, board);
  checkColumn(to, record?.settings.columns.testing);
  const waits = await landedLinks(github, ref, column);

  return { board, ref, to, item, record, card, waits };
};
