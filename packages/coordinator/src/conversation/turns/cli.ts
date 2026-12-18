import type {
  CliChatDeps,
  CliChatReply,
  CliChatRequest,
  TakenAction,
} from "../../cli-chat";
import type { ChatMessage } from "../../assistant/model";
import type { TurnOutcome } from "../../assistant/turn";
import { CoordinatorError } from "../../errors";
import { newId } from "../../ids";
import type { ChatParticipant } from "./assistant";
import { answerMessage, saveTurn, checkOrg } from "./assistant";

/** The channel a person's terminal proposals belong to: theirs, in one org. */
const channelOf = (login: string, org: string) =>
  `cli:${login.toLowerCase()}:${org}`;

/** Where one person's terminal conversations are kept, apart from everyone else's. */
const conversationKey = (login: string, id: string) =>
  `cli:${login.toLowerCase()}:${id}`;

const actionsOf = (outcome: TurnOutcome): Array<TakenAction> => {
  if (outcome.kind !== "answered") {
    return [];
  }

  return (outcome.acted ?? []).map(({ tool, what, maybe }) =>
    maybe ? { tool, links: what, maybe: true } : { tool, links: what },
  );
};

const confirmProposals = async (
  deps: CliChatDeps,
  who: ChatParticipant,
  ids: ReadonlyArray<string>,
) => {
  const { scope, login } = who;
  const lines: Array<string> = [];

  for (const id of ids) {
    const done = await deps.proposals.apply(id, {
      team: scope.slackTeam ?? "",
      login,
      owners: scope.githubOrgs,
      channel: channelOf(login, scope.id),
    });

    lines.push(done ? done.result : `${id} is gone already.`);
  }

  const user: ChatMessage = {
    role: "user",
    content: [{ text: "(confirmed what you proposed)" }],
  };

  return { user, reply: lines.join("\n"), actions: [], pending: [] };
};

const cliAnswer = async (
  deps: CliChatDeps,
  who: ChatParticipant,
  request: CliChatRequest,
) => {
  const { scope, login } = who;
  const { message } = request;

  if (!message) {
    throw new CoordinatorError("bad_request", "say what you want to ask");
  }

  const answered = await answerMessage(deps, who, {
    message,
    channel: channelOf(login, scope.id),
    user: `cli:${login.toLowerCase()}`,
    userName: login,
    surface: request.surface ?? "cli",
  });

  return { ...answered, actions: actionsOf(answered.outcome) };
};

const cliParticipant = async (
  deps: CliChatDeps,
  who: Pick<ChatParticipant, "scope" | "login">,
  id?: string,
) => {
  const { scope, login } = who;
  const conversationId = id ?? newId("cht");
  const conversation = conversationKey(login, conversationId);
  const chat = await deps.chats.getChat(conversation);

  if (id && !chat) {
    throw new CoordinatorError(
      "not_found",
      `no conversation ${id} of yours; it may have ended`,
    );
  }

  const participant = {
    ...who,
    conversation,
    threadTs: conversationId,
    chat,
    foreignOrg: (orgId: string) =>
      `that conversation is in another org (${orgId}); start a new one for ${scope.name}`,
  };

  checkOrg(participant, chat?.org);

  return participant;
};

export const cliTurn = async (
  deps: CliChatDeps,
  who: Pick<ChatParticipant, "scope" | "login">,
  request: CliChatRequest,
): Promise<CliChatReply> => {
  const participant = await cliParticipant(deps, who, request.conversationId);
  const { scope, threadTs: conversationId } = participant;

  const { user, reply, actions, pending } = request.confirm?.length
    ? await confirmProposals(deps, participant, request.confirm)
    : await cliAnswer(deps, participant, request);

  await saveTurn(deps, participant, { user, reply });

  return {
    conversationId,
    org: { id: scope.id, name: scope.name },
    reply,
    actions,
    pending,
  };
};
