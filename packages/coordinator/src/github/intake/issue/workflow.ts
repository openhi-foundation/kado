import type { Intake } from "../context";
import type { IssueDraft } from "./draft";
import {
  needsPlan,
  resolveWorkflow,
  deliveryPolicy,
  deliveryCards,
} from "@kado/protocol";

export async function planNeeded(
  ctx: Intake,
  { args: { issue }, conventions, boards, labels }: IssueDraft,
) {
  // Whether the repository's or its boards' settings ask for an approved
  // plan; the boards' plain-text rules are read when the card is checked.
  const columns = await issueColumns(ctx, issue.node_id);

  return needsPlan(
    [conventions?.plans, ...boards.map((b) => b.settings.plans)],
    { labels, columns, ...(issue.type && { type: issue.type.name }) },
  );
}

function workflowSettings({ boards, conventions, labels }: IssueDraft) {
  const deliveryBoard = deliverySettings(boards);

  return {
    labels,
    board: deliveryBoard,
    flags: { baseUpdates: conventions?.baseUpdates ?? "failure" },
  };
}

export async function pinWorkflow(ctx: Intake, draft: IssueDraft) {
  const {
    args: { repository, issue },
  } = draft;

  // Pin the organization's active software-delivery GFL workflow version and
  // derived policy on the task so later workflow edits only affect new runs.
  const orgWorkflows = await orgConfig(ctx, repository.owner.login);
  const settings = workflowSettings(draft);
  const resolvedDelivery = resolveWorkflow({ org: orgWorkflows, ...settings });

  if ("refused" in resolvedDelivery) {
    ctx.log({
      msg: "kado.workflow_refused",
      repository: repository.full_name,
      issue: issue.number,
      reason: resolvedDelivery.refused,
    });

    return undefined;
  }

  if (resolvedDelivery.workflow.engine.kind !== "kado") {
    return undefined;
  }

  const customDelivery = customWorkflow(
    orgWorkflows,
    resolvedDelivery.workflow.name,
  );

  return {
    name: resolvedDelivery.workflow.name,
    version: resolvedDelivery.workflow.version,
    policy: {
      ...deliveryPolicy(
        resolvedDelivery.workflow,
        deliveryCards(resolvedDelivery.columns, settings.board?.columns),
      ),
      // Only disable Testing QA when the org's own custom workflow removes it;
      // unboarded or multi-board cards using the built-in default keep QA enabled.
      ...(!customDelivery && { qaOnTesting: true }),
    },
  };
}

async function issueColumns(ctx: Intake, id?: string) {
  return id
    ? ((await ctx.coordinator?.boardItems(id)) ?? [])
        .map((i) => i.column)
        .filter((c): c is string => Boolean(c))
    : [];
}

function deliverySettings(boards: IssueDraft["boards"]) {
  return (
    boards.find((b) => b.settings.columns?.testing)?.settings ??
    boards[0]?.settings
  );
}

async function orgConfig(ctx: Intake, owner: string) {
  return (await ctx.coordinator?.getOrgWorkflows(owner))?.config;
}

function customWorkflow(
  org: Awaited<ReturnType<typeof orgConfig>>,
  name: string,
) {
  return Boolean(
    org?.workflows.some((w) => w.name.toLowerCase() === name.toLowerCase()),
  );
}
