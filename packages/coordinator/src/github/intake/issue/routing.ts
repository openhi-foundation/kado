import { teamAuthor } from "../requests";
import type { Intake } from "../context";
import type { RoleDefinition } from "@kado/protocol";
import type { IssueRequest } from "./request";
import { route } from "../../../models/router";
import { CoordinatorError } from "../../../errors";
import { errorMessage } from "../../../substrate/utils/strings";
import { QA_ROLE, REVIEWER_ROLE, LEAD_ROLE } from "@kado/protocol";

function roleText(issue: IssueRequest["issue"], comment?: string) {
  const text = [
    issue.title,
    ...(issue.body?.trim() && teamAuthor(issue.author_association)
      ? [issue.body.trim().slice(0, 2000)]
      : []),
    ...roleComment(comment),
  ].join("\n\n");

  return text;
}

/** An organization's roles for the router, or none to pick from. */
export async function rolesOf(
  ctx: Intake,
  owner: string,
): Promise<ReadonlyArray<RoleDefinition> | undefined> {
  return ctx.talk?.roles?.(owner).catch(() => undefined);
}

/**
 * Pick a work role for an issue when no `role:` label or caller-supplied role
 * is present (e.g. assignment, `kado` label, or ready-column sweep). Excludes
 * non-machine roles and internal workflow roles (`qa`, `reviewer`, `lead`) so
 * the router chooses among build roles (`jr-engineer`, `sr-engineer`,
 * `designer`, and custom org roles). Failures fall back to the default role.
 */
export async function routeIssueRole(
  ctx: Intake,
  { repository, issue, comment }: IssueRequest,
): Promise<string | undefined> {
  const owner = repository.owner.login;

  if (!ctx.talk) {
    return undefined;
  }

  try {
    return await chooseRole(ctx, { owner, issue, comment }, ctx.talk);
  } catch (error) {
    if (error instanceof CoordinatorError) {
      throw error;
    }

    ctx.log({
      msg: "kado.issue_role_route_failed",
      owner,
      issue: issue.number,
      error: errorMessage(error),
    });

    return undefined;
  }
}

async function buildRoles(ctx: Intake, owner: string) {
  return (await rolesOf(ctx, owner))?.filter(
    (r) =>
      r.machine &&
      r.name !== QA_ROLE &&
      r.name !== REVIEWER_ROLE &&
      r.name !== LEAD_ROLE,
  );
}

function roleComment(comment?: string) {
  return comment?.trim() ? [comment.trim().slice(0, 1000)] : [];
}

async function chooseRole(
  ctx: Intake,
  {
    owner,
    issue,
    comment,
  }: { owner: string; issue: IssueRequest["issue"]; comment?: string },
  talk: NonNullable<Intake["talk"]>,
) {
  const roles = await buildRoles(ctx, owner);

  if (!roles?.length) {
    return undefined;
  }

  const text = roleText(issue, comment);

  const routed = await route(
    await talk.router({ org: owner, purpose: "routing" }),
    text,
    { roles },
  );

  return routed.role;
}
