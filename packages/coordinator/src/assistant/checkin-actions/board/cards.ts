import { retryFacts } from "../retry";
import type {
  Coordinator,
  TaskRecord,
  PullRequestRecord,
} from "../../../coordinator";
import type { AssistantContext } from "../../assistant";
import type { BoardItem } from "../../github";
import { parseRef } from "../../github";
import type { CheckinServices } from "../input";

interface KadoFacts {
  run?:
    | "none"
    | ({
        state: string;
        reason?: string;
      } & ReturnType<typeof retryFacts>);
  waitingOn?: ReadonlyArray<string>;
  waitingForAnswer?: boolean;
  pr?: number;
  kadosPr?: boolean;
  lastNudgeAt?: string;
  phase?: string;
  fix?: string;
  feedbackWaiting?: number;
  leftToPeople?: boolean;
  urgent?: { kind: string; reason: string; since: string };
}

const runFacts = async (
  coordinator: Coordinator,
  task: TaskRecord,
): Promise<KadoFacts["run"]> => {
  const { assignmentIds } = task;
  const lastIndex = assignmentIds.length - 1;
  const last = await coordinator.getAssignment(assignmentIds[lastIndex]);

  return last
    ? {
        state: last.state,
        ...(last.reason && { reason: last.reason }),
        ...retryFacts(last),
      }
    : "none";
};

const taskFacts = async (
  coordinator: Coordinator,
  contentId: string,
  kado: KadoFacts,
) => {
  const task = await coordinator.taskForConversation(`github:${contentId}`);

  if (!task) {
    return;
  }

  kado.run = await runFacts(coordinator, task);

  // A worker that gave up, or a stop the Lead couldn't resolve.
  if (task.urgent) {
    kado.urgent = {
      kind: task.urgent.kind,
      reason: task.urgent.reason,
      since: task.urgent.at,
    };
  }

  waitingFacts(task, kado);

  if (task.pullRequestNumber) {
    kado.pr = task.pullRequestNumber;
  }
};

const pullFacts = async (
  coordinator: Coordinator,
  issue: string,
  kado: KadoFacts,
) => {
  const { owner, repo, number } = parseRef(issue);
  const pr = await coordinator.getPullRequest(`${owner}/${repo}`, number);

  if (!pr) {
    return;
  }

  kado.kadosPr = true;

  if (pr.applied) {
    kado.phase = pr.applied.phase;
  }

  if (pr.fix) {
    kado.fix = pr.fix.state;
  }

  followUpFacts(pr, kado);
};

const followUpFacts = (pr: PullRequestRecord, kado: KadoFacts) => {
  if (pr.followUp?.pending.length) {
    kado.feedbackWaiting = pr.followUp.pending.length;
  }

  if (pr.followUp?.paused) {
    kado.leftToPeople = true;
  }
};

const cardFacts = async (coordinator: Coordinator, item: BoardItem) => {
  const kado: KadoFacts = {};

  if (item.contentId) {
    await taskFacts(coordinator, item.contentId, kado);
  }

  if (item.issue) {
    if (item.kind === "PullRequest") {
      await pullFacts(coordinator, item.issue, kado);
    }

    const done = await coordinator.checkins.getItem(item.issue);

    if (done.lastNudgeAt) {
      kado.lastNudgeAt = done.lastNudgeAt;
    }
  }

  const { itemId: _i, contentId: _c, ...card } = item;

  return { ...card, kado };
};

/** Every open card on a board with where Kado stands on it. */
export const overview = async (
  { github, coordinator }: CheckinServices,
  board: string,
  { c, only }: { c: AssistantContext; only?: string },
) => {
  let items = (await github.items(board, c.checkin ? null : c.login)).filter(
    (i) => !i.archived && i.state !== "CLOSED" && i.state !== "MERGED",
  );

  if (only) {
    const col = only.toLowerCase();
    items = items.filter((i) =>
      Object.values(i.columns).some((v) => v.toLowerCase() === col),
    );
  }

  const cards = [];

  for (const item of items.slice(0, 60)) {
    cards.push(await cardFacts(coordinator, item));
  }

  return { items, cards };
};

const waitingFacts = (task: TaskRecord, kado: KadoFacts) => {
  if (task.waiting?.on?.length) {
    kado.waitingOn = task.waiting.on;
  } else if (task.waiting) {
    kado.waitingForAnswer = true;
  }
};
