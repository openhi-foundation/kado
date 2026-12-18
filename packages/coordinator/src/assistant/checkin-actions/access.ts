import type { Coordinator } from "../../coordinator";
import type { AssistantContext } from "../assistant";
import { Refused } from "../assistant";
import type { AssistantGitHub } from "../github";
import { parseRef } from "../github";
import { asksToMerge, mergeReadiness } from "../readiness";
import type { CheckinServices } from "./input";

export const readableRef = async (
  github: AssistantGitHub,
  c: AssistantContext,
  ref: string,
) => {
  const { owner, repo, number } = parseRef(ref);
  github.visibleOwner(c.owners, owner);

  if (!c.checkin) {
    await github.requireRole(`${owner}/${repo}`, c.login, "read");
  }

  return { owner, repo, number };
};

/** The item must be on a board Kado follows, in this workspace. */
export const followed = async (
  { github, coordinator }: CheckinServices,
  c: AssistantContext,
  ref: string,
) => {
  const { owner, repo, number } = await readableRef(github, c, ref);
  const issue = await github.issue(ref);

  const boards = new Set((await coordinator.listBoards()).map((b) => b.board));

  const on = (await coordinator.boardItems(issue.node_id)).filter((i) =>
    boards.has(i.board),
  );

  if (on.length === 0) {
    throw new Refused(`${ref} isn't on a board Kado follows`);
  }

  return { owner, repo, number, nodeId: issue.node_id, state: issue.state };
};

/** Nobody is told a PR is ready to merge unless GitHub would take it. */
export const refuseUnreadyMerge = async (
  github: AssistantGitHub,
  { item, text }: { item: string; text: string },
  c: AssistantContext,
) => {
  if (!asksToMerge(text)) {
    return;
  }

  const ready = await mergeReadiness(github, item, c.owners).catch(
    () => undefined,
  );

  if (!ready) {
    throw new Refused(
      `${item} isn't a PR Kado can check, so it can't be called ready to merge`,
    );
  }

  if (!ready.ready) {
    throw new Refused(
      `${item} isn't ready to merge: ${ready.blockers.map((b) => b.detail).join("; ")}. Ask for the human step in the way instead, with its link`,
    );
  }
};

export const findBoard = async (coordinator: Coordinator, board: string) =>
  (await coordinator.listBoards()).find(
    (b) => b.board.toLowerCase() === board.toLowerCase(),
  );

export const findBoardCard = async (
  github: AssistantGitHub,
  board: string,
  ref: string,
) =>
  (await github.items(board, null)).find(
    (i) => i.issue?.toLowerCase() === ref.toLowerCase(),
  );
