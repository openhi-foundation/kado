import type { ChatParticipant } from "./assistant";
import type { CardAction } from "../../teams/cards";
import type { ConversationTurn } from "../turn";
import type { TeamsActivity, TeamsMessage } from "../../teams/activity";
import { actionOf, proposalCard } from "../../teams/cards";
import type { TeamsChatDeps, TeamsResult } from "../../teams/chat";
import { handleTurn } from "../core";
import type { TurnResult } from "../core";
import { answerMessage, MAX_MESSAGE, saveTurn, isMember } from "./assistant";
import { teamsControls } from "./teams-controls";

export type TeamsActor = Parameters<TeamsChatDeps["control"]["cancel"]>[0] & {
  readonly tenant: string;
  readonly aad: string;
  readonly say: (message: TeamsMessage) => Promise<boolean>;
};

/** Who proposes and who approves is one person: a proposal is theirs alone. */
const channelOf = (org: string, tenant: string, aad: string) =>
  `teams:${org}:${tenant.toLowerCase()}:${aad.toLowerCase()}`;

const conversationKey = (tenant: string, conversation: string) =>
  `teams:${tenant.toLowerCase()}:${conversation}`;

/** The text of a message without Teams' `<at>Kado</at>` mention. */
const textOf = (activity: TeamsActivity) =>
  (activity.text ?? "")
    .replaceAll(/<at>.*?<\/at>/gi, "")
    .replaceAll("&nbsp;", " ")
    .trim();

const sendControl = async (
  who: TeamsActor,
  result: TurnResult,
): Promise<TeamsResult> => {
  if (result.kind === "ignored" || result.kind === "conversation") {
    return { kind: "ignored" };
  }

  await who.say({ text: result.text });

  return result.kind === "refused"
    ? { kind: "refused", reason: result.text }
    : { kind: result.kind };
};

const teamsCommand = async (
  deps: TeamsChatDeps,
  who: TeamsActor,
  { text, action }: { text: string; action?: CardAction },
) => {
  const { scope, login, conversation } = who;

  const turn: ConversationTurn = {
    surface: "teams",
    conversation,
    sender: { login, member: await isMember(deps, scope, login) },
    text,
    mentionsKado: true,
    direct: true,
    followed: true,
  };

  const controls = teamsControls(
    deps,
    who,
    action ? channelOf(scope.id, who.tenant, who.aad) : undefined,
  );

  if (!action) {
    return handleTurn(turn, controls);
  }

  return handleTurn(
    {
      ...turn,
      action:
        action.kind === "decide"
          ? { kind: "pick", key: action.key, option: action.outcome }
          : action,
    },
    controls,
  );
};

const FOREIGN_ORG = "conversation in another org";

type TeamsTurnInput = { message: string; from: TeamsActivity["from"] };

const talk = async (
  deps: TeamsChatDeps,
  who: TeamsActor,
  input: TeamsTurnInput,
): Promise<TeamsResult> => {
  const { scope, say, tenant, conversation: threadTs } = who;
  const conversation = conversationKey(tenant, threadTs);
  const chat = await deps.chats.getChat(conversation);

  if (chat?.org && chat.org !== scope.id) {
    await say({
      text: "This conversation belongs to another org; start a new one.",
    });

    return { kind: "refused", reason: FOREIGN_ORG };
  }

  const control = await teamsCommand(deps, who, { text: input.message });

  if (control.kind !== "conversation") {
    return sendControl(who, control);
  }

  const participant = {
    ...who,
    conversation,
    threadTs,
    chat,
    foreignOrg: () => FOREIGN_ORG,
  };

  return teamsAnswer(deps, participant, input);
};

const teamsAnswer = async (
  deps: TeamsChatDeps,
  participant: TeamsActor & ChatParticipant,
  input: TeamsTurnInput,
): Promise<TeamsResult> => {
  const { say, scope, tenant, aad } = participant;

  const { reply, user, pending } = await answerMessage(deps, participant, {
    message: input.message,
    channel: channelOf(scope.id, tenant, aad),
    user: `teams:${aad.toLowerCase()}`,
    userName: input.from?.name ?? participant.login,
    surface: "cli",
    surfaceName: "Microsoft Teams",
  });

  // Scan before saving: never feed a held secret to later turns.
  const sent = await say({ text: reply });
  await saveTurn(deps, participant, {
    user,
    reply: sent ? reply : "(a reply was held and not sent)",
  });

  for (const { id, summary } of pending) {
    await say({ text: summary, card: proposalCard(id, summary) });
  }

  return { kind: "answered" };
};

export const teamsTurn = async (
  deps: TeamsChatDeps,
  who: TeamsActor,
  activity: TeamsActivity,
): Promise<TeamsResult> => {
  const action = actionOf(activity.value);

  if (action) {
    return sendControl(
      who,
      await teamsCommand(deps, who, { text: "", action }),
    );
  }

  const message = textOf(activity);

  if (!message) {
    return { kind: "ignored" };
  }

  if (message.length > MAX_MESSAGE) {
    const reason = "That message is too long.";
    await who.say({ text: reason });

    return { kind: "refused", reason };
  }

  return talk(deps, who, { message, from: activity.from });
};
