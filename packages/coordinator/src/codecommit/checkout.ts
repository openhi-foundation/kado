import type { Checkout } from "@kado/protocol";
import type { CheckoutProvider } from "../checkout";
import type { AssignmentRecord } from "../coordinator";
import type { CodeCommitClient } from "./client";

/**
 * Mints a short-lived credential for git over HTTPS that can only read one
 * repository (an STS session with a GitPull-only policy). It is never a
 * push credential.
 */
export type ReadCredential = (
  repositoryName: string,
) => Promise<{ token: string; expiresAt: string }>;

/** CodeCommit's repository naming rules. */
export const isValidName = (name: string) =>
  name.length <= 100 && /^[\w.-]+$/.test(name) && !name.endsWith(".git");

/**
 * Read-only checkouts for tasks on a CodeCommit repository. The worker gets
 * a pull-only credential; the role that can push stays with the publisher.
 */
export class CodeCommitCheckout implements CheckoutProvider {
  public constructor(
    private readonly client: Pick<CodeCommitClient, "getRepository">,
    private readonly readCredential: ReadCredential,
    /**
     * The repositories this organization connected. Nothing outside it gets
     * a credential.
     * TODO(event intake card): populate from the connected repositories;
     * intake fills the source context this reads.
     */
    private readonly allowedRepositories: ReadonlyArray<string>,
  ) {}

  public async checkout(
    assignment: AssignmentRecord,
  ): Promise<Checkout | undefined> {
    const name = assignment.source.context?.codecommitRepository;
    if (typeof name !== "string" || !name) return undefined;
    return this.open(name);
  }

  public async checkoutRepository(
    repository: string,
  ): Promise<Checkout | undefined> {
    const name = repository.replace(/^codecommit:/, "");
    return repository.startsWith("codecommit:") ? this.open(name) : undefined;
  }

  private async open(name: string): Promise<Checkout | undefined> {
    if (!isValidName(name) || !this.allowedRepositories.includes(name)) {
      return undefined;
    }
    const { cloneUrlHttp } = await this.client.getRepository(name);
    const { token, expiresAt } = await this.readCredential(name);
    return { url: cloneUrlHttp, token, expiresAt };
  }
}
