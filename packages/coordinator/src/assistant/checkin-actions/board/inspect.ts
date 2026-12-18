import type { ReplenishCandidateInput } from "../../../checkins/pm";
import { parseBlockedBy, taskOpenWaits } from "../../../checkins/pm";

import { GitHubError } from "../../../github/app";
import type { AssistantGitHub, BoardItem } from "../../github";
import { parseRef } from "../../github";
import type { CheckinServices } from "../input";

const fetchOpenBlockers = async (
  github: AssistantGitHub,
  { owner: itemOwner, repo, number }: ReturnType<typeof parseRef>,
): Promise<Array<string>> => {
  try {
    const raw = await github.issueRequest(
      itemOwner,
      repo,
      "GET",
      `/issues/${number}/dependencies/blocked_by?per_page=100`,
    );

    return parseBlockedBy(raw, `${itemOwner}/${repo}`).open;
  } catch (error) {
    if (
      error instanceof GitHubError &&
      (error.status === 404 || error.status === 410)
    ) {
      return [];
    }

    throw error;
  }
};

const inspectItem = async (
  { github, coordinator }: CheckinServices,
  item: BoardItem,
  column: string,
): Promise<ReplenishCandidateInput | undefined> => {
  if (!item.issue || !item.contentId) {
    return undefined;
  }

  const { owner: itemOwner, repo, number } = parseRef(item.issue);

  const issue = await issueDetails(
    github,
    { owner: itemOwner, repo, number },
    item,
  );

  const blockers = await fetchOpenBlockers(github, {
    owner: itemOwner,
    repo,
    number,
  });

  const task = await coordinator.taskForConversation(
    `github:${item.contentId}`,
  );

  const openWaitsOn = [...blockers, ...taskOpenWaits(task)];

  return {
    contentId: item.contentId,
    itemId: item.itemId,
    ref: item.issue,
    number,
    ...issue,
    column,
    ...(openWaitsOn.length > 0 && { openWaitsOn }),
  };
};

export const inspectColumns = async (
  services: CheckinServices,
  items: BoardItem[],
  columns: readonly string[],
) => {
  const matches = new Set(columns.map((col) => col.trim().toLowerCase()));
  const candidates: ReplenishCandidateInput[] = [];

  const inspect = async (item: BoardItem) => {
    const fromColumn = Object.values(item.columns).find((v) =>
      matches.has(v.trim().toLowerCase()),
    );

    if (!fromColumn) {
      return;
    }

    const inspected = await inspectItem(services, item, fromColumn);

    if (inspected) {
      candidates.push(inspected);
    }
  };

  for (const item of items) {
    await inspect(item);
  }

  return candidates;
};

const issueDetails = async (
  github: AssistantGitHub,
  { owner: itemOwner, repo, number }: ReturnType<typeof parseRef>,
  item: BoardItem,
) => {
  const issue = await github.issueRequest<IssueDetails>(
    itemOwner,
    repo,
    "GET",
    `/issues/${number}`,
  );

  const { title, state, body, labels, assignees } = issue;

  return {
    title: title ?? item.title,
    body,
    state: state?.toUpperCase() ?? item.state,
    ...issuePeople(labels, assignees, item),
  };
};

type IssueDetails = {
  body?: string | null;
  title?: string;
  state?: string;
  labels?: Array<{ name: string }>;
  assignees?: Array<{ login: string }>;
};

const issuePeople = (
  labels: IssueDetails["labels"],
  assignees: IssueDetails["assignees"],
  item: BoardItem,
) => ({
  labels: labels?.map((l) => l.name) ?? item.labels,
  assignees: assignees?.map((a) => a.login) ?? item.assignees,
});
