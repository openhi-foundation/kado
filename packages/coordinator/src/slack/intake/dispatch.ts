import { noRuntime } from "./commands";
import type { SlackContext } from "./context";
import type { SlackRequest } from "./identify";
import { replyOnce } from "./identify";
import { ignore } from "./context";
import { start } from "./start";
import type { Route } from "../../models/router";
import { route } from "../../models/router";
import type { SlackAssistant } from "../integration";
import { recentLines, keepLine } from "./conversation/history";
import type { TaskRecord } from "../../coordinator";
import { answer, steer } from "./control";
import { forgetDmTask } from "./thread";

export async function dispatch(ctx: SlackContext, request: SlackRequest) {
  // Machines answer. Until a workspace has some, Kado is plain software.
  const runtime = await ctx.coordinator.runtimeFor(request.workspace.owners);

  if (!runtime) {
    await replyOnce(
      ctx,
      request,
      await noRuntime(ctx, request.workspace, request.thread),
    );

    return undefined;
  }

  // A file shared in a thread with nothing said: context, not a request.
  if (fileOnly(request)) {
    ignore(ctx, "a file with nothing said", { team: request.team });

    return undefined;
  }

  // A reply in a conversation that doesn't mention Kado may be people
  // talking to each other: the router decides whether Kado is needed,
  // and whether it answers a question the thread's work is waiting on.
  // The message copy of a mention counts too: whichever of the pair
  // arrives first is the one answered.
  const mentioned = mentionsBot(request);

  const routed = await routeRequest(ctx, request, {
    mentioned,
    owner: runtime.owner,
  });

  if (await handled(ctx, request, routed)) {
    return undefined;
  }

  return start(ctx, { ...request, owner: runtime.owner, routed, mentioned });
}

function fileOnly({ text, followed, event, direct }: SlackRequest) {
  return !text && followed && event.type !== "app_mention" && !direct;
}

function mentionsBot({ event, direct, install }: SlackRequest) {
  return (
    event.type === "app_mention" ||
    direct ||
    (event.text ?? "").includes(`<@${install.botUserId}>`)
  );
}

async function routeRequest(
  ctx: SlackContext,
  { waiting, conversing, followed, thread, text }: SlackRequest,
  { mentioned, owner }: { mentioned: boolean; owner: string },
): Promise<Route> {
  if (!ctx.helper) {
    return {
      intent: waiting ? "answer" : "work",
      tier: "medium",
      machine: true,
    };
  }

  const optional = followed && !mentioned;

  return route(
    await ctx.helper.router({ org: owner, purpose: "routing" }),
    text,
    await routingContext(ctx, ctx.helper, {
      conversing,
      owner,
      thread,
      optional,
      waiting,
    }),
  );
}

async function routingContext(
  ctx: SlackContext,
  helper: SlackAssistant,
  {
    conversing,
    owner,
    thread,
    optional,
    waiting,
  }: Pick<SlackRequest, "conversing" | "thread" | "waiting"> & {
    owner: string;
    optional: boolean;
  },
) {
  return {
    replying: conversing,
    optional,
    roles: await helper.roles?.(owner).catch(() => undefined),
    ...(optional && { recent: await recentLines(ctx, thread) }),
    ...(waiting && { question: waiting.question }),
  };
}

async function handled(
  ctx: SlackContext,
  request: SlackRequest,
  routed: Route,
) {
  const { waiting, team } = request;

  if (routed.intent === "answer" && waiting) {
    await respond(ctx, request, waiting.task);

    return true;
  }

  if (routed.intent === "none") {
    // Kept, so a later turn knows what was said.
    await keepLine(ctx, request);
    ignore(ctx, "not for Kado", { team });

    return true;
  }

  return routed.intent === "work" && steerExisting(ctx, request);
}

async function respond(
  ctx: SlackContext,
  request: SlackRequest,
  task: TaskRecord,
) {
  const said = await answer(ctx, task, request);

  if (request.dmReply?.taskId) {
    await forgetDmTask(ctx, request, request.dmReply);
  }

  await replyOnce(ctx, request, said);
}

// A request said in the thread of work that's going is for the agent
// doing it: steer it, for whoever asked for the work or anyone who can
// write to its repository.
async function steerExisting(ctx: SlackContext, request: SlackRequest) {
  const { threadTask, text, waiting } = request;

  if (!threadTask || !text || waiting) {
    return false;
  }

  const said = await steer(ctx, threadTask, request);

  if (!said) {
    return false;
  }

  await replyOnce(ctx, request, said);

  return true;
}
