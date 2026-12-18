/**
 * The rules QA runs are held to that the coordinator enforces: whether a
 * deployment holds the commit under test, and whether fixtures may be
 * written at an origin. The QA prompt states the rest to the agent.
 */

/** Where the tested version stands against the commit under test. */
export type QaVersion =
  | "intended"
  | "pending"
  | "failed"
  | "outdated"
  | "unknown"
  /** Run from the checkout itself; there is no deployment to be wrong. */
  | "local";

const sameCommit = (a: string, b: string): boolean => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
};

// Deployments ------------------------------------------------------------

export type DeploymentState =
  | "queued"
  | "pending"
  | "in_progress"
  | "success"
  | "failure"
  | "error"
  | "inactive"
  | "unknown";

export interface DeploymentView {
  readonly state: DeploymentState;
  /** The commit the deployment was made for, from GitHub. */
  readonly sha?: string;
  /** The revision the running target reports (a version endpoint), when it does. */
  readonly revision?: string;
  readonly url?: string;
}

export type DeploymentGate =
  | { readonly action: "proceed"; readonly revision: string }
  | { readonly action: "wait"; readonly reason: string }
  | {
      readonly action: "blocked";
      readonly version: Exclude<QaVersion, "intended" | "local" | "pending">;
      readonly reason: string;
    }
  | { readonly action: "timeout"; readonly reason: string };

/**
 * Whether a deployed target holds the commit under test. The revision the
 * target reports wins over the deployment's own sha. A deployment still in
 * progress waits; a failed, old or unknown one blocks, and none of those is
 * ever a reason to call the feature broken.
 */
export const gateDeployment = (
  commit: string,
  d: DeploymentView | undefined,
): DeploymentGate => {
  if (!d || d.state === "unknown") {
    return {
      action: "blocked",
      version: "unknown",
      reason: "no deployment of this commit could be found",
    };
  }
  if (d.state === "failure" || d.state === "error") {
    return {
      action: "blocked",
      version: "failed",
      reason: "the deployment failed",
    };
  }
  if (["queued", "pending", "in_progress"].includes(d.state)) {
    return { action: "wait", reason: `the deployment is ${d.state}` };
  }
  const revision = d.revision ?? d.sha;
  if (!revision) {
    return {
      action: "blocked",
      version: "unknown",
      reason: "the deployment succeeded but its revision isn't known",
    };
  }
  if (d.state === "inactive" || !sameCommit(revision, commit)) {
    return {
      action: "blocked",
      version: "outdated",
      reason: `the target runs ${revision.slice(0, 7)}, not ${commit.slice(0, 7)}`,
    };
  }
  return { action: "proceed", revision: revision.slice(0, 7) };
};

export interface WaitOptions {
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Looks at a deployment until it is ready or the bound passes: the gate's
 * answer when it stops waiting, or a timeout (a blocker, with the last
 * state) once `timeoutMs` has gone by.
 */
export const waitForDeployment = async (
  commit: string,
  look: () => Promise<DeploymentView | undefined>,
  options: WaitOptions,
): Promise<DeploymentGate & { readonly looks: number }> => {
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise((r) => {
        setTimeout(r, ms);
      }));
  const now = options.now ?? Date.now;
  const start = now();
  let looks = 0;
  for (;;) {
    looks++;
    const gate = gateDeployment(commit, await look());
    if (gate.action !== "wait") return { ...gate, looks };
    if (now() - start + options.intervalMs > options.timeoutMs) {
      return {
        action: "timeout",
        reason: `${gate.reason} after waiting ${Math.round(options.timeoutMs / 1000)}s`,
        looks,
      };
    }
    await sleep(options.intervalMs);
  }
};

// Fixtures ---------------------------------------------------------------

export interface FixtureTarget {
  readonly origin: string;
  /** The environment's name, such as "dev", "staging" or "production". */
  readonly environment?: string;
}

export interface FixtureConfig {
  /** Origins QA may write synthetic fixtures to. Empty or absent: none. */
  readonly origins?: ReadonlyArray<string>;
}

const PRODUCTION = /\b(prod|production|live)\b/i;

/**
 * Whether QA may create fixtures at a target: only an origin the
 * repository's configuration lists. Nothing is authorized by default, and
 * a production-looking environment is refused even when listed.
 */
export const authorizeFixtures = (
  target: FixtureTarget,
  config: FixtureConfig | undefined,
): { allowed: true } | { allowed: false; blocker: string } => {
  const origin = target.origin.replace(/\/+$/, "").toLowerCase();
  const listed = (config?.origins ?? []).some(
    (o) => o.replace(/\/+$/, "").toLowerCase() === origin,
  );
  if (!listed) {
    return {
      allowed: false,
      blocker: `${target.origin} isn't listed in this repository's QA fixture origins, so no test data was written there`,
    };
  }
  if (PRODUCTION.test(target.environment ?? "")) {
    return { allowed: false, blocker: "production is never seeded" };
  }
  return { allowed: true };
};
