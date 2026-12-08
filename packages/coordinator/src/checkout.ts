import type { Checkout } from "@kado/protocol";
import type { AssignmentRecord } from "./coordinator";

/**
 * Gives a cloud worker read access to the one repository an assignment needs.
 * Returns undefined when the assignment's source has no repository it can
 * open, and the worker then refuses the work.
 */
export interface CheckoutProvider {
  checkout(assignment: AssignmentRecord): Promise<Checkout | undefined>;
  /** Another repository of the run's workspace, in any organization served. */
  checkoutRepository?(repository: string): Promise<Checkout | undefined>;
  /**
   * A read-only token for some of one organization's repositories (names
   * without the owner), for an agent's `gh`: code, issues, PRs and CI,
   * never writes, and never another repository.
   */
  readToken?(
    owner: string,
    repositories: ReadonlyArray<string>,
  ): Promise<{ token: string; expiresAt: string } | undefined>;
}
