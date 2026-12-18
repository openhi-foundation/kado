import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import { parseRef } from "../../github";
import type { Blocker } from "../../readiness";
import { mergeReadiness } from "../../readiness";
import type { CheckinInput, CheckinServices } from "../input";
import { str, object } from "../input";
import { fixPull } from "./fix";

export const clearBlockers = (services: CheckinServices): Tool => ({
  spec: {
    name: "clear_blockers",
    description:
      "Before asking anyone to merge Kado's own PR, clear what Kado can: mark it ready for review when it's a draft with approvals and green checks, bring its branch up to date, and rerun a failed check that looks flaky (once). Follows its dependencies into other repositories and does the same on Kado's PRs there. Returns the readiness afterwards and what's left: `next` names the tools for the rest (request_review when nobody is asked, retry_work for stalled follow-ups) and the human steps nothing here can do.",
    inputSchema: object({ pull: str("owner/repo#number") }, ["pull"]),
  },
  run: run.bind(null, services),
});

const visitDependency = async (
  b: Blocker,
  fix: (target: string) => Promise<void>,
) => {
  if (b.kind !== "dependency" || !b.pull) {
    return;
  }

  try {
    await fix(b.pull);
  } catch (error) {
    if (!(error instanceof Refused)) {
      throw error;
    }
  }
};

const clearChain = async (
  services: CheckinServices,
  c: AssistantContext,
  ref: string,
) => {
  const { github, coordinator } = services;
  const done: Array<string> = [];
  const left: Array<string> = [];
  const seen = new Set<string>();

  const fix = async (target: string) => {
    if (seen.has(target.toLowerCase())) {
      return;
    }

    seen.add(target.toLowerCase());
    const { owner, repo, number } = parseRef(target);
    github.visibleOwner(c.owners, owner);
    const r = await mergeReadiness(github, target, c.owners);

    for (const b of r.blockers) {
      await visitDependency(b, fix);
    }

    if (
      r.state === "open" &&
      (await coordinator.getPullRequest(`${owner}/${repo}`, number))
    ) {
      await fixPull(services, { target, r, done, left });
    }
  };

  await fix(ref);

  return { done, left };
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github } = services;

  if (!c.checkin) {
    throw new Refused("only a check-in clears these");
  }

  const ref = String(input.pull);
  github.visibleOwner(c.owners, parseRef(ref).owner);
  const { done, left } = await clearChain(services, c, ref); // Check again.

  const { facts: _facts, ...after } = await mergeReadiness(
    github,
    ref,
    c.owners,
  );

  return {
    ...after,
    done,
    next: [
      ...left,
      ...(after.ready
        ? []
        : [
            "Ask people only for the human steps in `blockers`, with the link; follow a dependency's own blockers (retry_work for a stalled follow-up on Kado's PR).",
          ]),
    ],
  };
};
