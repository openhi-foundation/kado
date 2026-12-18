import type { AssistantContext, Tool } from "../../assistant";
import { readableRef } from "../access";
import { mergeReadiness } from "../../readiness";
import type { CheckinInput, CheckinServices } from "../input";
import { str, object } from "../input";

export const checkMerge = (services: CheckinServices): Tool => ({
  spec: {
    name: "merge_readiness",
    description:
      "Whether GitHub would merge a PR right now, or each thing in the way: draft, reviews missing or changes requested, checks failing or running, behind its base or conflicting, unresolved review threads, and PRs it depends on (in any repository of the workspace, such as a PR in another repo its description says it depends on) that aren't merged. Check this before telling anyone a PR is ready to merge; only `ready: true` is.",
    inputSchema: object({ pull: str("owner/repo#number") }, ["pull"]),
  },
  run: run.bind(null, services),
});

const run = async (
  { github }: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const ref = String(input.pull);
  await readableRef(github, c, ref);

  const { facts: _facts, ...readiness } = await mergeReadiness(
    github,
    ref,
    c.owners,
  );

  return readiness;
};
