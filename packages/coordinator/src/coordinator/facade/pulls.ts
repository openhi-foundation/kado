import type { ModelReport } from "@kado/protocol";
import type {
  FollowUpRecord,
  PullRequestRecord,
} from "../../substrate/types/github";
import {
  getPullRequest as fetchPullRequest,
  modelReport as buildOrgModelReport,
  putPullRequest as savePullRequest,
} from "../domains/pulls/records";
import type { PullRequestPatch } from "../domains/pulls/records";
import { updatePullRequest as patchPullRequest } from "../domains/pulls/updates";
import {
  backfillOpenPullIndex as runBackfillOpenPullIndex,
  listPullRequests as fetchPullRequests,
} from "../domains/pulls/backfill";
import {
  changeFollowUp as mutateFollowUp,
  countTouch as incrementTouch,
} from "../domains/pulls/followups";
import type { FacadeMethods } from "./groups/receiver";

export const pullMethods = {
  putPullRequest(record: PullRequestRecord): Promise<void> {
    return savePullRequest(this.ctx, record);
  },

  updatePullRequest(
    repository: string,
    number: number,
    fields: PullRequestPatch,
  ): Promise<void> {
    return patchPullRequest(this.ctx, { repository, number, fields });
  },

  changeFollowUp(
    repository: string,
    number: number,
    change: (
      current: FollowUpRecord | undefined,
      record: PullRequestRecord,
    ) => FollowUpRecord | undefined,
  ): Promise<FollowUpRecord | undefined> {
    return mutateFollowUp(this.ctx, {
      repository,
      number,
      change,
    });
  },

  backfillOpenPullIndex(): Promise<number> {
    return runBackfillOpenPullIndex(this.ctx);
  },

  listPullRequests(): Promise<Array<PullRequestRecord>> {
    return fetchPullRequests(this.ctx);
  },

  getPullRequest(
    repository: string,
    number: number,
  ): Promise<PullRequestRecord | undefined> {
    return fetchPullRequest(this.ctx, repository, number);
  },

  countTouch(
    repository: string,
    number: number,
    feedbackId: string,
  ): Promise<void> {
    return incrementTouch(this.ctx, {
      repository,
      number,
      feedbackId,
    });
  },

  modelReport(org: string): Promise<ModelReport> {
    return buildOrgModelReport(this.ctx, org);
  },
} satisfies FacadeMethods;
