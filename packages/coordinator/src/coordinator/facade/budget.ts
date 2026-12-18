import type { OrgSettings, OrgSpend, Usage } from "@kado/protocol";
import type { MonthBill } from "../../billing";
import type { DayGap } from "../../budget";
import type { KadoOrgScope } from "../../kado-orgs";
import type { OrgSettingsReader } from "../../substrate/types/common";
import { budgetReached as checkBudgetReached } from "../domains/budget/cap";
import {
  getOrgSettings as fetchOrgSettings,
  orgSpend as fetchOrgSpend,
} from "../domains/budget/spend-view";
import {
  putOrgSettings as saveOrgSettings,
  setMonthlyCap as updateMonthlyCap,
} from "../domains/budget/settings";
import { listSpend as fetchListSpend } from "../domains/budget/notices";
import { countModelCall as saveModelCall } from "../domains/spend/metering";
import { countLeadCall as saveLeadCall } from "../domains/spend/lead";
import {
  reconcileSpend as runReconcileSpend,
  spendGap as fetchSpendGap,
} from "../domains/spend/reconciliation";
import type { FacadeMethods } from "./groups/receiver";

export const budgetMethods = {
  /**
   * How a Kado org works, for a GitHub organization in it or its id;
   * defaults until someone sets it.
   */
  getOrgSettings(owner: string, scope?: KadoOrgScope): Promise<OrgSettings> {
    return fetchOrgSettings(this.ctx, owner, scope);
  },

  putOrgSettings(owner: string, settings: OrgSettings): Promise<OrgSettings> {
    return saveOrgSettings(this.ctx, owner, settings);
  },

  /** A Kado org's spend this month against its cap, by its id or a GitHub org in it. */
  orgSpend(org: string): Promise<OrgSpend> {
    return fetchOrgSpend(this.ctx, org);
  },

  /**
   * This month's spend for every Kado org that has some or a pool, each
   * with its GitHub organizations' shares.
   */
  listSpend(): Promise<Array<OrgSpend>> {
    return fetchListSpend(this.ctx);
  },

  /** Set a Kado org's monthly cap; held work goes if it's now under. */
  setMonthlyCap(org: string, usd: number): Promise<OrgSpend> {
    return updateMonthlyCap(this.ctx, org, usd);
  },

  /**
   * The Kado org's spend when it has reached its cap, so new work in any
   * of its GitHub organizations is held; undefined while it may run.
   * `seen` saves reads across a claim.
   */
  budgetReached(
    org: string,
    seen?: Map<string, OrgSpend>,
    readOrgSettings?: OrgSettingsReader,
  ): Promise<OrgSpend | undefined> {
    return checkBudgetReached(this.ctx, org, {
      seen,
      readOrgSettings,
    });
  },

  /**
   * Count a model call Kado made itself (routing a message, applying a
   * board's rules, reviewing an agent's action) toward the Kado org it
   * served: its tokens, priced by kind. No run counts with it.
   */
  countModelCall(org: string, purpose: string, usage: Usage): Promise<void> {
    return saveModelCall(this.ctx, { org, purpose, usage });
  },

  /**
   * Check Kado's month-to-date figure against the provider's bill for the
   * month, at most once an hour (each check is a paid Cost Explorer call).
   * When they differ by more than 5%, record the gap and use the higher
   * figure. Returns each month checked.
   */
  reconcileSpend(bill: MonthBill): Promise<Array<{ month: string } & DayGap>> {
    return runReconcileSpend(this.ctx, bill);
  },

  /**
   * The gap between Kado's count and the provider's bill for this month, as
   * the last check recorded it; undefined when none was made or the two are
   * within tolerance. Said in the next check-in.
   */
  spendGap(): Promise<
    ({ month: string } & DayGap & { checkedAt: string }) | undefined
  > {
    return fetchSpendGap(this.ctx);
  },

  /**
   * Count a model call the Lead made: toward the organization's spend like
   * any call, and toward the Lead's own share of the monthly cap.
   */
  countLeadCall(org: string, usage: Usage): Promise<void> {
    return saveLeadCall(this.ctx, org, usage);
  },
} satisfies FacadeMethods;
