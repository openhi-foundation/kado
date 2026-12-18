import type { SlackRequest } from "./identify";
import type { Route } from "../../models/router";
import type { SlackContext } from "./context";
import type { CreateTaskInput } from "../../coordinator";
import { turn } from "./conversation/turn";
import { startWork } from "./work/issue";

export type RoutedRequest = SlackRequest & {
  owner: string;
  routed: Route;
  mentioned: boolean;
};

// Talk goes to the assistant, and so does anything about work this
// thread already has: it can answer, pass feedback, cancel or report.
// Only a fresh request for work, said to Kado, starts new work here.
export async function start(
  ctx: SlackContext,
  request: RoutedRequest,
): Promise<CreateTaskInput | undefined> {
  const { routed, mentioned } = request;
  const busy = await isBusy(ctx, request);
  const newWork = routed.intent === "work" && mentioned && !busy;

  if (ctx.helper && conversational(request, newWork)) {
    return turn(ctx, request, { helper: ctx.helper });
  }

  return startWork(ctx, request);
}

async function isBusy(
  ctx: SlackContext,
  { threadTask, waiting }: SlackRequest,
) {
  return threadTask
    ? Boolean(waiting) ||
        Boolean(await ctx.coordinator.activeAssignment(threadTask)) ||
        Boolean(threadTask.pullRequestNumber)
    : false;
}

function conversational(
  { text, conversing, threadTask, routed }: RoutedRequest,
  newWork: boolean,
) {
  return Boolean(
    !newWork && text && (conversing || threadTask || routed.intent !== "work"),
  );
}
