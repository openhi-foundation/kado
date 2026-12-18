import type { AssistantContext, Tool } from "../assistant";
import { readableRef } from "./access";
import type { CheckinInput, CheckinServices } from "./input";
import { str, object } from "./input";

export const itemActivity = (services: CheckinServices): Tool => ({
  spec: {
    name: "item_activity",
    description:
      "What's been said on an issue or PR lately: its description (body, cut at 20,000 characters), comments, reviews and review comments with who and when (each cut at 4,000 characters, except Kado's own, which are kept up to 20,000; when the total passes 60,000 the oldest are shortened first), the PR's requested reviewers, draft and merge state, and who spoke last.",
    inputSchema: object({ item: str("owner/repo#number") }, ["item"]),
  },
  run: run.bind(null, services),
});

const run = async (
  { github }: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const ref = String(input.item);
  await readableRef(github, c, ref);

  return github.activity(ref);
};
