import type { AssistantContext } from "../assistant";
import type { Coordinator } from "../../coordinator";

const conversationOrg = async (
  coordinator: Coordinator,
  context: AssistantContext,
) => {
  // The Kado org the conversation is for: the workspace's, else the
  // first GitHub organization's.
  return (
    (context.team
      ? await coordinator
          .kadoOrgFor({ slackTeam: context.team })
          .catch(() => undefined)
      : undefined) ??
    (context.owners[0]
      ? await coordinator
          .kadoOrgFor({ githubOwner: context.owners[0] })
          .catch(() => undefined)
      : undefined)
  );
};

export const orgLine = async (
  coordinator: Coordinator,
  context: AssistantContext,
) => {
  const kadoOrg = await conversationOrg(coordinator, context);

  if (!kadoOrg?.seeded) {
    return `This workspace's GitHub organizations: ${context.owners.join(", ") || "none yet"}. You can't see or touch anything outside them.`;
  }

  const owners = [...new Set([...context.owners, ...kadoOrg.githubOrgs])];

  return `You work for the ${kadoOrg.name} Kado org (${kadoOrg.id}). Its GitHub organizations: ${owners.join(", ") || "none yet"}. Its working hours, roles, models, QA logins and monthly budget are set once for the Kado org and apply across all of them. You can't see or touch anything outside them.`;
};
