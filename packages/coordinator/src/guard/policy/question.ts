import type { HeldRecord, HeldWhere } from "../../substrate/types/guard";
import { writeEvent } from "../../substrate/utils/log";
import type { HeldSenders } from "./replay";
import { githubNotice, slackNotice } from "./notices";
import { withOutboundAllowed } from "./allowance";

export const logAskFailure = (id: string, error: string) => {
  writeEvent({ msg: "kado.held_ask_failed", id, error });
};

type Question = Pick<HeldRecord, "id" | "what" | "reason">;

const askSlack = async (
  where: Extract<HeldWhere, { kind: "slack" }>,
  slack: NonNullable<HeldSenders["slack"]>,
  { id, what, reason }: Question,
) => {
  const token = await slack.token(where.team);

  if (!token) {
    return;
  }

  const notice = slackNotice(id, what, reason);
  await slack.api.call("chat.postMessage", token, {
    channel: where.channel,
    ...(where.threadTs &&
      where.threadTs !== "dm" && { thread_ts: where.threadTs }),
    text: notice.text,
    blocks: JSON.stringify(notice.blocks),
  });
};

export const askHeld = async (
  where: HeldWhere,
  { id, what, reason }: Question,
  { senders, githubLogin }: { senders: HeldSenders; githubLogin?: string },
) => {
  await withOutboundAllowed(async () => {
    if (where.kind === "github" && senders.github) {
      await senders.github.request(
        where.installationId,
        "POST",
        `/repos/${where.repository}/issues/${where.number}/comments`,
        {
          body: githubNotice(id, what, reason, githubLogin)
            .replace("before posting it", "before sending it")
            .replace("to post it as written", "to send it"),
        },
        where.repository.split("/")[1],
      );
    } else if (where.kind === "slack" && senders.slack) {
      await askSlack(where, senders.slack, { id, what, reason });
    }
  });
};
