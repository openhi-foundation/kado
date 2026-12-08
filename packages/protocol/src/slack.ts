import { z } from "zod";

/** A Slack workspace's team id, as Slack writes it. */
export const SlackTeamId = z
  .string()
  .regex(/^T[A-Z0-9]+$/, "expected a team id like T0123ABC");

/** A channel's id, as Slack writes it (not its name). */
export const SlackChannelId = z
  .string()
  .regex(/^[CGD][A-Z0-9]+$/, "expected a channel id like C0123ABC");

/**
 * A workspace Kado serves, and the GitHub owners its members may direct.
 * Members never see or act on work for any other owner. Empty while the
 * workspace is still onboarding.
 */
export const SlackWorkspaceSettings = z.object({
  name: z.string().max(200).optional(),
  owners: z.array(z.string().regex(/^[\w.-]+$/, "expected a GitHub owner")),
});
export type SlackWorkspaceSettings = z.infer<typeof SlackWorkspaceSettings>;

/** The repository a channel's requests go to when they don't name one. */
export const SlackChannelSettings = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name"),
});
export type SlackChannelSettings = z.infer<typeof SlackChannelSettings>;
