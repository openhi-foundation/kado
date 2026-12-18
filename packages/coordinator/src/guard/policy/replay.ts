import { z } from "zod";
import type { HeldSend, HeldRecord } from "../../substrate/types/guard";
import type { AssistantToolHost } from "../../assistant/host";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { GitHubApp } from "../../github/app";
import type { Permission } from "../../github/oauth";
import type { SlackApi } from "../../slack/api";
import type { WiredCoordinatorContext } from "../../substrate/middleware/context";
import type { Guard } from "../module";
import { textValue } from "../../text";
import { postedText } from "./fields";
import type { Fields } from "./fields";
import type { HeldDecider } from "./held-access";

/** How Kado sends what a person allowed, and where it asks. */
export interface HeldSenders {
  readonly github?: GitHubApp;
  readonly slack?: {
    readonly api: SlackApi;
    /** A workspace's bot token, never stored with what was held. */
    readonly token: (team: string) => Promise<string | undefined>;
  };
  /** A person's access to a repository, as Kado's GitHub App sees it. */
  readonly access?: {
    permission(owner: string, repo: string, login: string): Promise<Permission>;
  };
  /** Run one of Kado's tools for a run, past the guard. */
  readonly tool?: (
    name: string,
    input: Fields,
    assignment: AssignmentRecord,
  ) => ReturnType<AssistantToolHost["run"]>;
}

export type SenderFactory = () => Promise<HeldSenders>;

const factory = z.function();

export const isSenderFactory = (
  source: HeldSenders | SenderFactory,
): source is SenderFactory => factory.safeParse(source).success;

/** Text as Slack sections, which hold at most 3,000 characters each. */
const textSections = (text: string) =>
  (text.match(/[\s\S]{1,3000}/g) ?? [""]).slice(0, 50).map((part) => ({
    type: "section",
    text: { type: "mrkdwn", text: part || " " },
  }));

export type HeldStore = {
  readonly guard: Pick<
    Guard,
    "putHeld" | "getHeld" | "takeHeld" | "allowOutbound" | "recordGuardEvent"
  >;
  readonly getAssignment: WiredCoordinatorContext["readAssignment"];
};

const replayTool = async (
  send: Extract<HeldSend, { kind: "tool" }>,
  senders: HeldSenders,
  { store, record }: { store: HeldStore; record: HeldRecord },
) => {
  const assignment = record.assignmentId
    ? await store.getAssignment(record.assignmentId)
    : undefined;

  if (!assignment || !senders.tool) {
    throw new Error("the run that asked for it is gone");
  }

  await senders.tool(send.tool, send.input, assignment);
};

const replayGitHub = async (
  send: Extract<HeldSend, { kind: "github" }>,
  senders: HeldSenders,
) => {
  if (!senders.github) {
    throw new Error("GitHub isn't connected");
  }

  await senders.github.request(
    send.installationId,
    send.method,
    send.path,
    send.fields,
    send.repository,
  );
};

const slackContent = (fields: Fields) => {
  const text = textValue.parse(fields.text ?? "");

  return {
    text,
    // Its own blocks, or its text in sections, in place of the
    // notice's buttons.
    blocks:
      postedText.safeParse(fields.blocks).data ??
      JSON.stringify(textSections(text)),
  };
};

const replaySlack = async (
  send: Extract<HeldSend, { kind: "slack" }>,
  senders: HeldSenders,
  by: HeldDecider,
) => {
  const team = send.team || by.team || "";
  const { slack } = senders;
  const token = slack && (await slack.token(team));

  if (!token) {
    throw new Error("Slack isn't connected");
  }

  await slack.api.call("chat.update", token, {
    channel: send.channel,
    ts: send.ts,
    ...slackContent(send.fields),
  });
};

export const replay = async (
  store: HeldStore,
  senders: HeldSenders,
  { record, by }: { record: HeldRecord; by: HeldDecider },
): Promise<void> => {
  const { send } = record;

  switch (send.kind) {
    case "tool":
      return replayTool(send, senders, { store, record });
    case "github":
      return replayGitHub(send, senders);
    case "slack":
      return replaySlack(send, senders, by);
    case "redeliver":
      return store.guard.allowOutbound(send.outbox, send.fingerprint);
  }
};
