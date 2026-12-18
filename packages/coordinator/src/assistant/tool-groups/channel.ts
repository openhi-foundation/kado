import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str } from "../checkin-actions/input";
import { textValue } from "../../text";
import { Refused } from "../assistant";

export const rememberTool = ({ coordinator }: AssistantDeps): Tool => ({
  spec: {
    name: "remember",
    description:
      "Save a short note for this channel when someone asks you to remember something, or gives context to keep (which repositories the channel is about, what names mean, how the team works). Every later conversation in this channel sees it. One fact per note, in plain words.",
    inputSchema: object({ text: str("the note, a sentence or two") }, ["text"]),
  },
  run: async ({ text }, c) => {
    const note = await coordinator.checkins
      .addChannelNote({
        team: c.team,
        channel: c.channel,
        text: textValue.parse(text ?? ""),
        by: c.login ?? c.userName,
      })
      .catch((error: unknown) => {
        throw new Refused(
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      });

    return {
      saved: note,
      next: "Tell them what you saved, in their words.",
    };
  },
});

export const forgetTool = ({ coordinator }: AssistantDeps): Tool => ({
  spec: {
    name: "forget",
    description:
      "Remove one of this channel's notes, by its id from the notes in your instructions, when someone says it's wrong or out of date.",
    inputSchema: object({ id: str("the note's id, like cn_1a2b3c4d") }, ["id"]),
  },
  run: async ({ id }, c) =>
    (await coordinator.checkins.removeChannelNote(
      c.team,
      c.channel,
      String(id),
    ))
      ? { forgotten: String(id) }
      : { forgotten: false, next: "No note has that id; say so." },
});

export const askKadoTeam = (deps: AssistantDeps): Tool => ({
  spec: {
    name: "ask_kado_team",
    description:
      "Pass a request to the Kado team: access, machines for an organization, a problem you can't solve, or anything the person wants a human for.",
    inputSchema: object(
      { message: str("what they need, in a sentence or two") },
      ["message"],
    ),
  },
  run: async ({ message }, c) => {
    const told = await deps.admin?.notify(
      `*${c.userName}*${c.login ? ` (GitHub ${c.login})` : ""} in *${c.workspaceName ?? c.team}*: ${String(message)}`,
      { team: c.team, channel: c.channel, threadTs: c.threadTs },
    );

    return told
      ? {
          told: true,
          next: "Tell them the Kado team will reply in this thread.",
        }
      : {
          told: false,
          next: "The Kado team couldn't be reached; say so.",
        };
  },
});
