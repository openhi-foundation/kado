import type { ChatMessage } from "../../assistant/model";
import type { IngressEnvelope } from "../../ingress";
import type { TaskRecord } from "../../substrate/types/task";
import type {
  ProposalRecord,
  SlackMention,
  SlackMentionRecord,
} from "../../substrate/types/slack";
import {
  getChat as fetchChat,
  holdSlackRequest as saveHeldSlackRequest,
  putChat as saveChat,
  takeSlackRequests as takeHeldSlackRequests,
  updateChat as mutateChat,
} from "../domains/chat/conversations";
import {
  issueWatchers as fetchIssueWatchers,
  watchIssue as saveIssueWatcher,
} from "../domains/chat/watchers";
import {
  putProposal as saveProposal,
  takeProposal as takeStoredProposal,
} from "../domains/chat/proposals";
import {
  putSlackMention as saveSlackMention,
  slackMentions as resolveSlackMentions,
} from "../domains/slack/mentions";
import { taskForConversation as fetchTaskForConversation } from "../domains/tasks/conversations";
import type { FacadeMethods } from "./groups/receiver";

export const chatMethods = {
  /** Save who a GitHub login is in a Slack workspace, for mentions only. */
  putSlackMention(
    ...[team, login, user, by]: [
      team: string,
      login: string,
      user: string,
      by: string,
    ]
  ): Promise<SlackMentionRecord> {
    return saveSlackMention(this.ctx, {
      team,
      login,
      user,
      by,
    });
  },

  /**
   * How to mention each GitHub login in a Slack workspace: the person who
   * signed in as it, else who someone said it is there. Logins nobody
   * linked are left out.
   */
  slackMentions(
    team: string,
    logins: ReadonlyArray<string>,
  ): Promise<Map<string, SlackMention>> {
    return resolveSlackMentions(this.ctx, team, logins);
  },

  /**
   * A Slack thread wants to hear how Kado's work on an issue goes, wherever
   * it's started. Kept for two weeks.
   */
  watchIssue(
    issueNodeId: string,
    thread: { team: string; channel: string; threadTs: string },
  ): Promise<void> {
    return saveIssueWatcher(this.ctx, issueNodeId, thread);
  },

  issueWatchers(
    issueNodeId: string,
  ): Promise<Array<{ team: string; channel: string; threadTs: string }>> {
    return fetchIssueWatchers(this.ctx, issueNodeId);
  },

  /** Keep a request until its sender links GitHub; at most a day. */
  holdSlackRequest(user: string, envelope: IngressEnvelope): Promise<void> {
    return saveHeldSlackRequest(this.ctx, user, envelope);
  },

  /** Take the requests held for a person, oldest first, removing them. */
  takeSlackRequests(user: string): Promise<Array<IngressEnvelope>> {
    return takeHeldSlackRequests(this.ctx, user);
  },

  /**
   * The open task for a conversation (a Slack thread, a GitHub issue), so a
   * reply there reaches it. The newest task wins.
   */
  taskForConversation(conversation: string): Promise<TaskRecord | undefined> {
    return fetchTaskForConversation(this.ctx, conversation);
  },

  /** A conversation with the assistant; gone a week after it last moved. */
  getChat(
    conversation: string,
  ): Promise<
    | { messages: Array<ChatMessage>; startedBy: string; org?: string }
    | undefined
  > {
    return fetchChat(this.ctx, conversation);
  },

  putChat(
    ...[conversation, messages, user, org]: [
      conversation: string,
      messages: ReadonlyArray<ChatMessage>,
      user: string,
      org?: string,
    ]
  ): Promise<void> {
    return saveChat(this.ctx, {
      conversation,
      messages,
      user,
      org,
    });
  },

  updateChat(
    ...[conversation, build, user, org]: [
      conversation: string,
      build: Parameters<typeof mutateChat>[1]["build"],
      user: string,
      org?: string,
    ]
  ): Promise<void> {
    return mutateChat(this.ctx, {
      conversation,
      build,
      user,
      org,
    });
  },

  /** Keep a proposal until someone confirms or discards it, at most a week. */
  putProposal(proposal: ProposalRecord): Promise<void> {
    return saveProposal(this.ctx, proposal);
  },

  /**
   * Take a proposal to act on it, removing it so a second click does
   * nothing. Undefined when it's gone already, or, given `only`, when it
   * isn't that team's (or channel's): then it stays put, untouched.
   */
  takeProposal(
    id: string,
    only?: { team: string; channel?: string },
  ): Promise<ProposalRecord | undefined> {
    return takeStoredProposal(this.ctx, id, only);
  },
} satisfies FacadeMethods;
