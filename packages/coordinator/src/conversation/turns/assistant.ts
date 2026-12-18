import { z } from "zod";
import type { OrgRoleCheck } from "../../access";
import type { AssistantContext } from "../../assistant/assistant";
import { trim } from "../../assistant/assistant";
import type { ChatMessage } from "../../assistant/model";
import { DO_IT } from "../../assistant/proposals";
import type { TurnOutcome } from "../../assistant/turn";
import { CoordinatorError } from "../../errors";
import { newId } from "../../ids";
import type { KadoOrgScope } from "../../kado-orgs";

export const MAX_MESSAGE = 20_000;

/** Minimal conversation record shape needed by chat turn orchestration. */
export interface ChatRecordView {
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly startedBy: string;
  readonly org?: string;
}

export interface ChatTurnDeps {
  readonly chats: {
    getChat(conversation: string): Promise<ChatRecordView | undefined>;
    updateChat(
      conversation: string,
      build: (
        current: ChatRecordView | undefined,
      ) => ReadonlyArray<ChatMessage>,
      user: string,
      org?: string,
    ): Promise<void>;
  };
  readonly role: OrgRoleCheck;
  readonly answer: (args: {
    readonly context: AssistantContext;
    readonly owner: string;
    readonly messages: ReadonlyArray<ChatMessage>;
    readonly turnId: string;
    readonly role?: string;
  }) => Promise<TurnOutcome>;
}

export interface ChatParticipant {
  readonly login: string;
  readonly scope: KadoOrgScope;
  readonly conversation: string;
  readonly threadTs: string;
  readonly chat: ChatRecordView | undefined;
  readonly foreignOrg: (org: string) => string;
}

/** Check owners in order; stop making role requests at the first match. */
export const isMember = (
  deps: ChatTurnDeps,
  scope: KadoOrgScope,
  login: string,
) =>
  scope.githubOrgs.reduce(
    async (matched, owner) =>
      (await matched) || (await deps.role(owner, login)) !== "none",
    Promise.resolve(false),
  );

export const checkOrg = (who: ChatParticipant, org?: string) => {
  if (org && org !== who.scope.id) {
    throw new CoordinatorError("bad_request", who.foreignOrg(org));
  }
};

/** Only the org check and history merge may run again on a write conflict. */
export const saveTurn = (
  deps: ChatTurnDeps,
  who: ChatParticipant,
  turn: { user: ChatMessage; reply: string },
) =>
  deps.chats.updateChat(
    who.conversation,
    (latest) => {
      checkOrg(who, latest?.org);

      return trim([
        ...(latest?.messages ?? []),
        turn.user,
        { role: "assistant", content: [{ text: turn.reply }] },
      ]);
    },
    who.login,
    who.scope.id,
  );

const proposalBlock = z.object({ elements: z.array(z.unknown()) });

const proposalButton = z.object({
  action_id: z.literal(DO_IT),
  value: z.string().min(1),
});

const pendingOf = ([summary, blocks]: Parameters<AssistantContext["post"]>) =>
  (blocks ?? []).flatMap((block) => {
    const result = proposalBlock.safeParse(block);

    if (!result.success) {
      return [];
    }

    return result.data.elements.flatMap((element) => {
      const button = proposalButton.safeParse(element);

      return button.success ? [{ id: button.data.value, summary }] : [];
    });
  });

const turnReply = (outcome: TurnOutcome, teams: boolean) => {
  if (outcome.kind === "answered") {
    return outcome.text;
  }

  const surface = teams
    ? "Teams chat can't start yet"
    : "terminal conversation can't start";

  return `That needs a machine with a checkout of the code (${outcome.reason}), which a ${surface}. Ask Kado in Slack or on the GitHub issue instead.`;
};

type ChatPrompt = Pick<
  AssistantContext,
  "channel" | "user" | "userName" | "surface" | "surfaceName"
> & { message: string };

export const answerMessage = async (
  deps: ChatTurnDeps,
  who: ChatParticipant,
  input: ChatPrompt,
) => {
  const { scope, login, threadTs } = who;
  const { message, ...surface } = input;
  const posted: Array<Parameters<AssistantContext["post"]>> = [];
  const turnId = newId("trn");

  const user: ChatMessage = {
    role: "user",
    content: [{ text: `@${login}: ${message}` }],
  };

  const outcome = await deps.answer({
    context: {
      ...surface,
      team: scope.slackTeam ?? "",
      threadTs,
      login,
      owners: scope.githubOrgs,
      workspaceName: scope.name,
      assignmentId: turnId,
      post: async (...post) => {
        posted.push(post);
      },
    },
    owner: scope.githubOrgs[0] ?? scope.id,
    messages: [...(who.chat?.messages ?? []), user],
    turnId,
  });

  return {
    user,
    outcome,
    reply: turnReply(outcome, Boolean(input.surfaceName)),
    pending: posted.flatMap(pendingOf),
  };
};
