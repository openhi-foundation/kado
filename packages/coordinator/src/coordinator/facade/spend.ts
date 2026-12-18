import type { ImageUse, OrgSpend, Usage } from "@kado/protocol";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import { releaseHeld as releaseBudgetHeld } from "../domains/budget/release";
import { dueBudgetNotices as fetchDueBudgetNotices } from "../domains/budget/notices";
import { leadSpend as fetchLeadSpend } from "../domains/spend/lead";
import {
  chargeImages as saveChargeImages,
  countTurnSpend as saveTurnSpend,
} from "../domains/spend/turns";
import type { FacadeMethods } from "./groups/receiver";

export const spendMethods = {
  /**
   * What the Lead has spent this month against its share of the Kado org's
   * cap: the budget, whether it's near it (80%) and whether it's used it.
   */
  leadSpend(owner: string): Promise<{
    readonly spentUsd: number;
    readonly budgetUsd: number;
    readonly near: boolean;
    readonly over: boolean;
  }> {
    return fetchLeadSpend(this.ctx, owner);
  },

  /**
   * Count a conversation turn Kado answered in the coordinator, without a
   * machine, toward its organization's spend this month.
   */
  countTurnSpend(
    ...[org, usage, turnId, options = {}]: [
      org: string,
      usage: Usage | undefined,
      turnId: string,
      options?: { readonly run?: boolean },
    ]
  ): Promise<boolean> {
    return saveTurnSpend(this.ctx, {
      org,
      usage,
      turnId,
      run: options.run,
    });
  },

  /**
   * Count pictures a run generated: toward the run, and the cost toward its
   * organization's spend this month.
   */
  chargeImages(
    assignment: Pick<AssignmentRecord, "assignmentId" | "repository">,
    use: ImageUse,
    caps: { readonly count: number; readonly bytes: number },
  ): Promise<boolean> {
    return saveChargeImages(this.ctx, {
      assignment,
      use,
      caps,
    });
  },

  /**
   * Put held work back on its pool's queue, in the order it arrived, for
   * every organization (or just `org`) that's under its cap again: raised,
   * or a new month. Run by the scheduled backstop. Returns how many went.
   */
  releaseHeld(org?: string): Promise<number> {
    return releaseBudgetHeld(this.ctx, org);
  },

  /**
   * This month's notices that are due: a warning at 80% of an
   * organization's cap and a notice at the cap, each taken (recorded) here
   * so it's handed out once a month.
   */
  dueBudgetNotices(): Promise<
    Array<{ kind: "warn" | "cap"; spend: OrgSpend }>
  > {
    return fetchDueBudgetNotices(this.ctx);
  },
} satisfies FacadeMethods;
