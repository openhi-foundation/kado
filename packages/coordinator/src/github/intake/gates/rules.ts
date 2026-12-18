import type { CreateTaskInput } from "../../../coordinator";
import type { CardCase, CardCall } from "../../card-rules";
import type { Intake } from "../context";
import type { GateCheck, HoldMessage } from "./readiness";
import type { CardPlace } from "../../boards";
import { evaluateRules } from "../../card-rules";
import { errorMessage } from "../../../substrate/utils/strings";
import { HOLD_MARKER } from "./hold-message";

function ruleIssue(
  task: CreateTaskInput,
  labels?: string[],
): CardCase["issue"] {
  const c = ruleContext(task);

  return {
    ref: `${String(c.owner)}/${String(c.repo)}#${String(c.issueNumber)}`,
    title: task.title,
    ...(c.issueType && { type: String(c.issueType) }),
    labels:
      labels ??
      String(c.issueLabels ?? "")
        .split(", ")
        .filter(Boolean),
    ...(c.requestedBy && { requestedBy: String(c.requestedBy) }),
  };
}

type IssueLabel = string | { name: string };

function isLabelText(label: IssueLabel): label is string {
  return typeof label === "string";
}

async function currentLabels(ctx: Intake, task: CreateTaskInput) {
  const c = ruleContext(task);

  return ctx.app
    .request<{ labels?: Array<IssueLabel> }>(
      Number(c.installationId),
      "GET",
      `/repos/${String(c.owner)}/${String(c.repo)}/issues/${Number(c.issueNumber)}`,
      undefined,
      String(c.repo),
    )
    .then((i) => (i.labels ?? []).map((l) => (isLabelText(l) ? l : l.name)))
    .catch(() => undefined);
}

async function checkRules(
  ctx: Intake,
  { event, task }: GateCheck,
  places: ReadonlyArray<CardPlace>,
): ReturnType<typeof evaluateRules> {
  const c = ruleContext(task);

  const labels =
    event === "recheck" ? await currentLabels(ctx, task) : undefined;

  let model;

  try {
    model = await ctx.talk?.router({
      org: String(c.owner),
      purpose: "card_rules",
    });
  } catch (error) {
    const message = errorMessage(error);

    if (message) {
      return { ok: false, error: message };
    }
  }

  return evaluateRules(model, {
    event,
    issue: ruleIssue(task, labels),
    boards: places.map((p) => ({
      name: p.name,
      ...(p.column && { column: p.column }),
      ready: p.ready,
      rules: p.rules ?? "",
    })),
  });
}

function columnHold(places: ReadonlyArray<CardPlace>): HoldMessage | undefined {
  const waiting = places.filter(
    (p) => p.ready.length && (!p.column || !p.ready.includes(p.column)),
  );

  if (!waiting.length) {
    return undefined;
  }

  return {
    ready: false,
    reason: "column",
    body: [
      HOLD_MARKER,
      ...waiting.map(
        (p) =>
          `This is ${p.column ? `in ${p.column}` : "not in a column"} on ${p.name}. I'll start when it moves to ${p.ready.join(" or ")}.`,
      ),
    ].join("\n"),
  };
}

export async function byRules(
  ctx: Intake,
  args: GateCheck,
  places: ReadonlyArray<CardPlace>,
): Promise<HoldMessage | { plan: true } | undefined> {
  const ruled = places.filter((p) => p.rules);

  if (!ruled.length) {
    return args.event === "mentioned" ? undefined : columnHold(places);
  }

  const issue = args.task.source.link;
  const evaluated = await checkRules(ctx, args, places);

  if (evaluated.ok) {
    return ruleResult(ctx, args, evaluated.call);
  }

  const boards = ruled.map((p) => p.name);
  ctx.log({
    msg: "kado.card_rules_unverified",
    issue,
    boards,
    error: evaluated.error,
  });

  return {
    ready: false,
    reason: "unverified",
    body: [
      HOLD_MARKER,
      `I couldn't check the rules on ${boards.join(" or ")} right now. I'll keep checking and start once the rules can be evaluated.`,
    ].join("\n"),
  };
}

function ruleContext(task: CreateTaskInput) {
  return task.source.context ?? {};
}

function ruleResult(
  ctx: Intake,
  args: GateCheck,
  call: CardCall,
): HoldMessage | { plan: true } | undefined {
  const issue = args.task.source.link;
  ctx.log({
    msg: "kado.card_rules",
    issue,
    start: call.start,
    reason: call.reason,
  });

  return call.start
    ? call.plan
      ? { plan: true }
      : undefined
    : {
        ready: false,
        reason: "rules",
        body: [HOLD_MARKER, call.say].join("\n"),
      };
}
