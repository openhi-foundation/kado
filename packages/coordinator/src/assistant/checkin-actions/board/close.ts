import type { BoardItem } from "../../github";
import type { CloseDecision } from "../../../checkins/pm";
import { closeWithEvidence } from "../../../checkins/pm";
import type { Coordinator } from "../../../coordinator";
import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import type { CheckinInput, CheckinServices } from "../input";
import { str, BOARD, object } from "../input";
import { followed, findBoard, findBoardCard } from "../access";
import { readEvidence } from "./evidence";

export const pmCloseDone = (services: CheckinServices): Tool => ({
  spec: {
    name: "pm_close_done",
    description:
      "Check-ins only, as the PM: close an issue whose PR merged and whose production deploy or QA passed. Kado checks both itself (the board card's merged PR, and either a successful production deployment that includes the merge or a passing Kado QA report on the PR) and links the evidence in a comment; never a card in the testing column. When the board's rules say people move cards to Done, pass people_close: true and it asks once instead (say so in the check-in), and refuses to ask again. Logged on the item.",
    inputSchema: object(
      {
        board: str(BOARD),
        item: str("owner/repo#number of the issue"),
        pull: str("owner/repo#number of its merged PR"),
        people_close: {
          type: "boolean",
          description:
            "the board's rules say people move cards to Done: ask instead of closing",
        },
      },
      ["board", "item", "pull"],
    ),
  },
  run: run.bind(null, services),
});

type CloseTarget = { ref: string; pullRef: string; board: string };

const checkCard = async (
  { github, coordinator }: CheckinServices,
  { ref, pullRef, board }: CloseTarget,
) => {
  const card = await findBoardCard(github, board, ref);

  if (!card) {
    throw new Refused(`${ref} isn't a card on ${board}`);
  }

  const record = await findBoard(coordinator, board);
  const testing = record?.settings.columns.testing;

  if (
    testing &&
    Object.values(card.columns).some(
      (v) => v.toLowerCase() === testing.toLowerCase(),
    )
  ) {
    throw new Refused(
      `${ref} is waiting in ${testing} for people to test; a person closes it`,
    );
  }

  checkClosingPull(card, pullRef, ref);
};

const checkClosingPull = (card: BoardItem, pullRef: string, ref: string) => {
  const merged = (card.mergedPulls ?? []).filter(
    (m) => m.pull.toLowerCase() === pullRef.toLowerCase(),
  );

  if (!merged.length) {
    throw new Refused(`${pullRef} isn't a merged PR that closes ${ref}`);
  }
};

const askToClose = async (
  coordinator: Coordinator,
  { ref, pullRef }: CloseTarget,
  evidence: string[],
) => {
  const before = await coordinator.checkins.getItem(ref);

  if (before.actions.some((a) => a.action === "asked_close")) {
    return {
      asked: false,
      why: "already asked on an earlier check-in; leave it out",
    };
  }

  await coordinator.checkins.noteAction(
    ref,
    "asked_close",
    `${pullRef} merged, ${evidence.join("; ")}`,
  );

  return {
    asked: true,
    say: `${ref} is done (${pullRef} merged, ${evidence.join("; ")}). Move it to Done? I'd close it.`,
  };
};

const closeIssue = async (
  { coordinator, github }: CheckinServices,
  { ref, pullRef, number }: CloseTarget & { number: number },
  decision: Extract<CloseDecision, { close: true }>,
) => {
  const [owner, repo] = ref.split("#")[0].split("/");
  // Close first, so a failed close leaves no comment behind.
  await github.issueRequest(owner, repo, "PATCH", `/issues/${number}`, {
    state: "closed",
    state_reason: "completed",
  });
  await github.issueRequest(owner, repo, "POST", `/issues/${number}/comments`, {
    body: `Closing: ${pullRef} merged and ${decision.evidence.length > 1 ? "its evidence passed" : "the evidence passed"}.\n${decision.evidence.map((e) => `- ${e}`).join("\n")}`,
  });
  await coordinator.checkins.noteAction(
    ref,
    "close",
    `${pullRef}; ${decision.evidence.join("; ")}`,
  );

  return { closed: ref, evidence: decision.evidence };
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github, coordinator } = services;

  if (!c.checkin) {
    throw new Refused("only a check-in closes done work");
  }

  const target = await closeTarget(services, input, c);
  const { pullRef, ref } = target;
  const evidence = await readEvidence(github, pullRef);

  const decision = closeWithEvidence(
    { open: true, mergedPulls: [pullRef], evidence },
    input.people_close === true ? "people" : "kado",
  );

  if (!decision.close) {
    if (!decision.ask) {
      throw new Refused(`${ref}: ${decision.why}`);
    }

    return askToClose(coordinator, target, evidence);
  }

  return closeIssue(services, target, decision);
};

const closeTarget = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github } = services;
  const board = String(input.board);
  const ref = String(input.item);
  const pullRef = String(input.pull);
  github.visibleOwner(c.owners, board.split("/")[0]);
  const item = await followed(services, c, ref);

  if (item.state?.toLowerCase() !== "open") {
    throw new Refused(`${ref} is already closed`);
  }

  const target = { ref, pullRef, board };
  await checkCard(services, target);

  return { ...target, number: item.number };
};
