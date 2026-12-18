import type { Connector } from "../connector";

/**
 * AWS CodeCommit as a git host connector, beside GitHub. Its IAM access
 * stays with the coordinator: workers get pull-only checkouts and the
 * coordinator publishes PRs. Event intake (EventBridge) comes with a later
 * card. Egress is pinned to the two CodeCommit hosts of the configured
 * region, with no wildcards.
 */
export const assertValidRegion = (region: string): void => {
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) {
    throw new Error(`invalid AWS region: ${region}`);
  }
};

export const codeCommitConnector = (region: string): Connector => {
  assertValidRegion(region);
  return {
    id: "codecommit",
    egress: [
      `git-codecommit.${region}.amazonaws.com`,
      `codecommit.${region}.amazonaws.com`,
    ],
  };
};
