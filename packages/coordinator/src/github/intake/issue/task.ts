import type { IssueDraft } from "./draft";
import type { CreateTaskInput } from "../../../coordinator";
import type { RenderedMemory } from "../../../memory-provider";
import type { Intake } from "../context";
import { planNeeded, pinWorkflow } from "./workflow";
import { readMemory } from "./memory";
import { issueText } from "./text";
import type { IssueRequest } from "./request";
import { issueDraft } from "./draft";
import { IMAGE_TYPES } from "../../../attachments";
import { figmaLinks } from "../../../figma";
import { withPlan, withDesignOptions } from "./instructions";
import { DESIGNER_ROLE } from "@kado/protocol";
import { held } from "../gates/held";

function branchContext({ args, labels }: IssueDraft) {
  const { issue } = args;

  return {
    ...(args.onto && {
      ontoPull: args.onto.pullNumber,
      ontoRef: args.onto.headRef,
    }),
    requestedBy: args.requestedBy,
    ...(labels.length && { issueLabels: labels.join(", ") }),
    ...(issue.type && { issueType: issue.type.name }),
  };
}

function issueSource(
  draft: IssueDraft,
  base: string,
): CreateTaskInput["source"] {
  const { args, conventions } = draft;
  const { issue, repository } = args;

  return {
    kind: "github",
    deliveryId: args.deliveryId,
    link: issue.html_url,
    context: {
      installationId: args.installationId,
      owner: repository.owner.login,
      repo: repository.name,
      issueNumber: issue.number,

      ...(issue.node_id && { issueNodeId: issue.node_id }),
      defaultBranch: base,
      ...branchContext(draft),
      ...(issue.node_id && { conversation: `github:${issue.node_id}` }),
      // The repository's conventions as they were when the work came in,
      // so a retried delivery names and validates the PR the same way.
      ...(conventions && {
        branchTemplate: conventions.branch,
      }),
    },
    ...sourceSettings(conventions),
  };
}

function sourceSettings(conventions: IssueDraft["conventions"]) {
  return {
    ...(conventions?.types && { branchTypes: conventions.types }),
    ...(conventions?.checks && { checks: conventions.checks }),
  };
}

function extraFields(
  { attachments, role }: IssueDraft,
  notes?: RenderedMemory,
) {
  return {
    ...(attachments.length && { attachments }),
    ...(role?.machine && { role }),
    ...memoryFields(notes),
  };
}

function memoryFields(notes?: RenderedMemory) {
  return notes?.sources.length
    ? { memorySources: [...notes.sources] }
    : undefined;
}

async function draftTask(ctx: Intake, draft: IssueDraft) {
  const { args, conventions, agent } = draft;
  const { repository, issue } = args;

  // Work asked for on an open PR starts from its branch and goes onto it.
  const base = baseBranch(args, conventions);

  const planned = await planNeeded(ctx, draft);
  const notes = await readMemory(ctx, repository.owner.login, repository.name);
  const workflow = await pinWorkflow(ctx, draft);

  const drafted: CreateTaskInput = {
    source: issueSource(draft, base),
    title: issue.title,
    instructions: issueText(draft, notes),
    repository: repository.full_name,
    baseRef: base,
    agentProfile: agent,

    ...extraFields(draft, notes),
    ...(workflow && { workflow }),
  };

  return { drafted, planned };
}
/**
 * An issue as a task: what it says, what happened before, the boards'
 * notes and the request, with the images on it and any passed in, such as
 * a Slack thread's. Undefined while it's held for its card to be ready.
 */

export async function issueTask(ctx: Intake, args: IssueRequest) {
  const { issue } = args;
  const draft = await issueDraft(ctx, args);
  const { attachments, comment, role } = draft;
  const { drafted, planned } = await draftTask(ctx, draft);

  // A design is a Figma link or an image on the ticket, not a document.
  const hasDesign =
    attachments.some((a) => IMAGE_TYPES.has(a.mimeType)) ||
    figmaLinks(`${issue.body ?? ""}\n${comment}`).length > 0;

  const task = withPlan(
    withDesignOptions(drafted, role?.name === DESIGNER_ROLE, hasDesign),
    planned,
  );

  const check = await held(ctx, args, task);

  if (check.held) {
    return undefined;
  }

  return withPlan(task, check.plan);
}

function baseBranch(
  args: IssueRequest,
  conventions: IssueDraft["conventions"],
) {
  return (
    args.onto?.headRef ?? conventions?.base ?? args.repository.default_branch
  );
}
