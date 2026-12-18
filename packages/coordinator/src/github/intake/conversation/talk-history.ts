import type { Intake } from "../context";
import type { IssueDelivery, User } from "../webhook";
import type { TurnInput } from "./turn";
import type { ChatMessage } from "../../../assistant/model";

export async function seen(
  ctx: Intake,
  { repository, installationId, issue }: IssueDelivery,
  comment: TurnInput["comment"],
) {
  // Seen: the way a person shows they're on it.
  await ctx.app
    .request(
      installationId,
      "POST",
      comment.id
        ? `/repos/${repository.full_name}/issues/comments/${comment.id}/reactions`
        : `/repos/${repository.full_name}/issues/${issue.number}/reactions`,
      { content: "eyes" },
      repository.name,
    )
    .catch(() => undefined);
}

function chatMessage(
  ctx: Intake,
  { user, body }: { user?: User; body: string },
): ChatMessage {
  const text = body.slice(0, 2000);

  if (user?.login === ctx.app.botLogin) {
    return { role: "assistant", content: [{ text }] };
  }

  return {
    role: "user",
    content: [
      {
        text: `${speaker(user)}: ${text}`,
      },
    ],
  };
}

export async function talkHistory(
  ctx: Intake,
  { repository, installationId, issue }: IssueDelivery,
) {
  const commentsReply = await ctx.app
    .request<
      Array<{
        user?: { login: string; type?: string };
        body?: string;
        author_association?: string;
      }>
    >(
      installationId,
      "GET",
      `/repos/${repository.full_name}/issues/${issue.number}/comments?per_page=100`,
      undefined,
      repository.name,
    )
    .catch(() => []);

  const comments = Array.isArray(commentsReply) ? commentsReply : [];

  const history: Array<ChatMessage> = [
    {
      role: "user",
      content: [
        {
          text: `${issue.pull_request ? "PR" : "Issue"} ${repository.full_name}#${issue.number}: ${issue.title}\n\n${(issue.body ?? "").trim().slice(0, 4_000) || "(no description)"}`,
        },
      ],
    },
    ...comments
      .slice(-20)

      .flatMap(({ user, body }) =>
        body && !body.includes("<!-- kado:")
          ? [chatMessage(ctx, { user, body })]
          : [],
      ),
  ];

  return history;
}

function speaker(user?: User) {
  return `@${user?.login ?? "someone"}${user?.type === "Bot" ? " (bot)" : ""}`;
}
