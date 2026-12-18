import type { SlackContext } from "./context";
import { ignore } from "./context";
import { atLeast } from "../../github/oauth";

export interface SlackUser {
  readonly id: string;
  readonly team_id?: string;
  readonly deleted?: boolean;
  readonly is_bot?: boolean;
  readonly is_restricted?: boolean;
  readonly is_ultra_restricted?: boolean;
  readonly real_name?: string;
  readonly profile?: { display_name?: string; real_name?: string };
}

/** What to call a Slack person. */
export const preferredName = (user: SlackUser) =>
  user.profile?.display_name || user.profile?.real_name || user.real_name;

export const displayName = (user: SlackUser) =>
  preferredName(user) || "someone";

export const shortName = (user: SlackUser, id: string) =>
  user.profile?.display_name || user.real_name || id;

/** A person's display name, for posts on their behalf. */
export async function nameOf(
  ctx: SlackContext,
  team: string,
  user: string,
): Promise<string> {
  const install = await ctx.installs.get(team);

  if (!install) {
    return user;
  }

  try {
    const { user: found } = await ctx.api.call<{ user: SlackUser }>(
      "users.info",
      install.botToken,
      { user },
    );

    return shortName(found, user);
  } catch {
    return user;
  }
}

/** The user, when they're a full member of this workspace; logged otherwise. */
export async function member(
  ctx: SlackContext,
  token: string,
  { id, team }: { id: string; team: string },
) {
  const { user } = await ctx.api.call<{ user: SlackUser }>(
    "users.info",
    token,
    { user: id },
  );

  const reason = exclusion(ctx, user, team);

  if (reason) {
    ignore(ctx, reason, { team, user: id });

    return undefined;
  }

  return user;
}

function exclusion(ctx: SlackContext, user: SlackUser, team: string) {
  if (user.deleted || user.is_bot) {
    return "sender is not a person";
  } else if (user.is_restricted || user.is_ultra_restricted) {
    return "sender is a guest";
  }

  return externalSender(ctx, user, team);
}

function externalSender(ctx: SlackContext, user: SlackUser, team: string) {
  // Without GitHub sign-in there's no way to tell what a person from
  // another workspace may direct.
  return !ctx.people && user.team_id && user.team_id !== team
    ? "sender is from another workspace"
    : undefined;
}

export async function allowed(
  ctx: SlackContext,
  { owner, repo, login }: { owner: string; repo: string; login: string },
  need: "read" | "write",
) {
  if (!ctx.people) {
    return true;
  }

  return atLeast(await ctx.people.access.permission(owner, repo, login), need);
}
