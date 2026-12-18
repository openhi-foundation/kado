import type { AssistantContext } from "../assistant";
import type { Coordinator } from "../../coordinator";
import { orgOf } from "../../substrate/utils/strings";

export const workspaceLines = async (
  coordinator: Coordinator,
  context: AssistantContext,
) => {
  const followed = (await coordinator.listBoards()).filter((b) =>
    context.owners.includes(orgOf(b.board)),
  );

  const named = (b: (typeof followed)[number]) =>
    b.project?.title ? `${b.project.title} (${b.board})` : b.board;

  const boards = followed.map(named);

  const known = (await coordinator.listRepositories()).filter((r) =>
    context.owners.includes(orgOf(r.name)),
  );

  const repositories = known.map((r) => r.name);

  // Repositories that are one project: work in one often needs the other.
  const projects = known.flatMap((r) =>
    (r.settings.related ?? []).map(
      (rel) =>
        `- ${r.name} works with ${rel.repository}${rel.note ? `: ${rel.note}` : ""}`,
    ),
  );

  const notes = await coordinator.checkins.getChannelNotes(
    context.team,
    context.channel,
  );

  return { followed, named, boards, repositories, projects, notes };
};

export const projectLines = ({
  boards,
  repositories,
  projects,
}: Awaited<ReturnType<typeof workspaceLines>>) => [
  `Boards Kado follows: ${boards.join(", ") || "none yet"}. Repositories Kado has settings for: ${repositories.join(", ") || "none yet"}.`,
  ...(projects.length
    ? [
        "Repositories that belong together (Kado checks them out side by side for work in the first):",
        ...projects,
      ]
    : []),
];

export const channelLines = ({
  notes,
}: Awaited<ReturnType<typeof workspaceLines>>) =>
  notes.length
    ? [
        "",
        "What people here told you to remember about this channel (id, then the note):",
        ...notes.map((n) => `- ${n.id}: ${n.text} (${n.by})`),
      ]
    : [];
