import type { TeamsConversationRef } from "./activity";
import { decisionCard, noticeCard } from "./cards";
import type { TeamsOutbound } from "./outbound";

/**
 * What Kado starts on its own in Teams: scheduled check-ins, a worker's
 * question, and a workflow waiting at a decision. Where each goes is the
 * caller's to say (the org's configured channel, or the asker's DM).
 */
export class TeamsNotices {
  public constructor(private readonly outbound: TeamsOutbound) {}

  public checkin(to: TeamsConversationRef, board: string, text: string) {
    return this.outbound.send(to, {
      text: `Check-in on ${board}\n${text}`,
      card: noticeCard(`Check-in on ${board}`, text),
    });
  }

  public question(to: TeamsConversationRef, task: string, question: string) {
    return this.outbound.send(to, {
      text: `A question on ${task}\n${question}`,
      card: noticeCard(`A question on ${task}`, question),
    });
  }

  public decision(
    to: TeamsConversationRef,
    key: string,
    summary: string,
    outcomes: ReadonlyArray<string>,
  ) {
    return this.outbound.send(to, {
      text: summary,
      card: decisionCard(key, summary, outcomes),
    });
  }
}
