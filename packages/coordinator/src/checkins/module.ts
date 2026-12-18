import type { CoordinatorContext } from "../substrate/middleware/context";
import type { ChannelNote, CheckinItemRecord } from "../substrate/types/slack";
import type { CheckinReport } from "./changes";
import {
  commitCheckinReports,
  getCheckinReport,
  getUrgentDm,
  putCheckinReport,
  putCheckinThread,
  putPendingCheckinReport,
  putUrgentDm,
} from "./reports";
import { getCheckinSurfaced, putCheckinSurfaced } from "./surfaced";
import {
  getCheckinItem,
  hasCheckinDm,
  noteCheckinAction,
  takeCheckinDm,
  takeCheckinNudge,
} from "./nudges";
import { addCheckinAsks, noteCheckinReply } from "./asks";
import { addChannelNote, getChannelNotes, removeChannelNote } from "./notes";

export class Checkins {
  public constructor(private readonly ctx: CoordinatorContext) {}

  public getReport(board: string): Promise<CheckinReport | undefined> {
    return getCheckinReport(this.ctx, board);
  }

  public putReport(report: CheckinReport): Promise<void> {
    return putCheckinReport(this.ctx, report);
  }

  /** Hold a report until the check-in post succeeds. */
  public putPendingReport(
    assignmentId: string,
    report: CheckinReport,
  ): Promise<void> {
    return putPendingCheckinReport(this.ctx, assignmentId, report);
  }

  public commitReports(assignmentId: string): Promise<void> {
    return commitCheckinReports(this.ctx, assignmentId);
  }

  public putThread(
    team: string,
    channel: string,
    threadTs: string,
  ): Promise<void> {
    return putCheckinThread(this.ctx, { team, channel, threadTs });
  }

  public putUrgentDm(
    team: string,
    user: string,
    dm: Parameters<typeof putUrgentDm>[1]["dm"],
  ): Promise<void> {
    return putUrgentDm(this.ctx, { team, user, dm });
  }

  public getUrgentDm(
    team: string,
    user: string,
  ): ReturnType<typeof getUrgentDm> {
    return getUrgentDm(this.ctx, team, user);
  }

  public addAsks(
    team: string,
    user: string,
    items: ReadonlyArray<string>,
  ): Promise<void> {
    return addCheckinAsks(this.ctx, { team, user, items });
  }

  /** Only replies in a check-in thread or the recipient's DM reset nudges. */
  public noteReply(
    team: string,
    user: string,
    where: Parameters<typeof noteCheckinReply>[1]["where"],
  ): Promise<void> {
    return noteCheckinReply(this.ctx, { team, user, where });
  }

  /** Exclude items already reported by this run from its DMs. */
  public noteSurfaced(
    assignmentId: string,
    items: ReadonlyArray<string>,
  ): Promise<void> {
    return putCheckinSurfaced(this.ctx, assignmentId, items);
  }

  public getSurfaced(assignmentId: string): Promise<Array<string>> {
    return getCheckinSurfaced(this.ctx, assignmentId);
  }

  public hasDm(assignmentId: string, login: string): Promise<boolean> {
    return hasCheckinDm(this.ctx, assignmentId, login);
  }

  /** Claim the one DM per person per run; false if already claimed. */
  public takeDm(assignmentId: string, login: string): Promise<boolean> {
    return takeCheckinDm(this.ctx, assignmentId, login);
  }

  public getItem(item: string): Promise<CheckinItemRecord> {
    return getCheckinItem(this.ctx, item);
  }

  public noteAction(
    item: string,
    action: string,
    detail?: string,
  ): Promise<void> {
    return noteCheckinAction(this.ctx, { item, action, detail });
  }

  /** Atomically claim a nudge; false once this run has reached max. */
  public takeNudge(assignmentId: string, max: number): Promise<boolean> {
    return takeCheckinNudge(this.ctx, assignmentId, max);
  }

  public getChannelNotes(
    team: string,
    channel: string,
  ): Promise<Array<ChannelNote>> {
    return getChannelNotes(this.ctx, team, channel);
  }

  public addChannelNote(
    input: Parameters<typeof addChannelNote>[1],
  ): Promise<ChannelNote> {
    return addChannelNote(this.ctx, input);
  }

  public removeChannelNote(
    team: string,
    channel: string,
    id: string,
  ): Promise<boolean> {
    return removeChannelNote(this.ctx, { team, channel, id });
  }
}
