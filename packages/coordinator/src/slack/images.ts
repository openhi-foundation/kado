import { slackImages, type FoundImage, type SlackFile } from "../attachments";
import type { SlackApi } from "./api";

/**
 * The images shared in a Slack conversation, newest first: a thread's
 * messages, or a DM's recent ones. Needs the files:read scope to download
 * them; reading the messages needs the history scopes Kado already has.
 */
export const conversationImages = async (
  api: SlackApi,
  token: string,
  channel: string,
  threadTs: string,
): Promise<Array<FoundImage>> => {
  const { messages = [] } =
    threadTs === "dm"
      ? await api.call<{ messages?: Array<{ files?: Array<SlackFile> }> }>(
          "conversations.history",
          token,
          { channel, limit: 20 },
        )
      : await api.call<{ messages?: Array<{ files?: Array<SlackFile> }> }>(
          "conversations.replies",
          token,
          { channel, ts: threadTs, limit: 100 },
        );
  // History comes newest first; a thread's replies oldest first.
  const newestFirst = threadTs === "dm" ? messages : [...messages].reverse();
  return newestFirst.flatMap((m) =>
    slackImages(m.files ?? [], token, "the Slack conversation"),
  );
};
