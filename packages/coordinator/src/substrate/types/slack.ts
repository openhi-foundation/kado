import { SlackChannelSettings, SlackWorkspaceSettings } from "@kado/protocol";
import { z } from "zod";
import { storedRecord } from "../../table";
import { jsonStringOf } from "./common";

export const SlackWorkspaceRecord = SlackWorkspaceSettings.safeExtend({
  team: z.string(),
  updatedAt: z.string(),
});

export type SlackWorkspaceRecord = z.infer<typeof SlackWorkspaceRecord>;

export const SlackChannelRecord = SlackChannelSettings.safeExtend({
  team: z.string(),
  channel: z.string(),
  updatedAt: z.string(),
});

export type SlackChannelRecord = z.infer<typeof SlackChannelRecord>;

/** What check-ins did about one issue or PR. */
export const CheckinItemRecord = z.object({
  item: z.string(),
  lastNudgeAt: z.string().optional(),
  /** The newest actions first, a few kept for the agent and for people. */
  actions: z.array(
    z.object({
      action: z.string(),
      at: z.string(),
      detail: z.string().optional(),
    }),
  ),
});

export type CheckinItemRecord = z.infer<typeof CheckinItemRecord>;

/** Something a person told Kado to remember in a channel. */
export const ChannelNote = z.object({
  id: z.string(),
  text: z.string(),
  /** Who said it: a GitHub login, or a Slack name. */
  by: z.string(),
  at: z.string(),
});

export type ChannelNote = z.infer<typeof ChannelNote>;

/** Notes kept per channel, and the longest one. */
export const MAX_CHANNEL_NOTES = 30;

export const MAX_CHANNEL_NOTE_CHARS = 600;

/**
 * A message as a conversation keeps it between turns: text, and the tool
 * calls and results around it. Images and documents are sent with a turn
 * and never kept.
 */
export const StoredChatMessage = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.array(
    z.xor([
      z.object({ text: z.string() }),
      z.object({
        toolUse: z.object({
          toolUseId: z.string(),
          name: z.string(),
          input: z.json(),
        }),
      }),
      z.object({
        toolResult: z.object({
          toolUseId: z.string(),
          content: z.array(
            z.xor([
              z.object({ json: z.json() }),
              z.object({ text: z.string() }),
            ]),
          ),
          status: z.enum(["success", "error"]).optional(),
        }),
      }),
    ]),
  ),
});

/** A proposal's payload, as kept with it until someone decides (JSON-decoded). */
const ProposalPayload = z.record(z.string(), z.json());

export const ProposalRecord = z.object({
  id: z.string(),
  kind: z.string(),
  payload: z.record(z.string(), z.unknown()),
  summary: z.string(),
  team: z.string(),
  channel: z.string(),
  threadTs: z.string(),
  /** The Slack person it was proposed to. */
  user: z.string(),
  createdAt: z.string(),
});

export type ProposalRecord = z.infer<typeof ProposalRecord>;

const proposalFields = storedRecord(
  ProposalRecord.omit({ payload: true }),
  "proposal",
);

const storedProposalPayload = jsonStringOf(ProposalPayload);

/** A proposal as stored, with its payload kept as JSON text. */
export const readProposal = (
  item: Parameters<typeof proposalFields>[0],
): ProposalRecord => ({
  ...proposalFields(item),
  payload: storedProposalPayload.decode(String(item.payload)),
});

/** Where a workspace's onboarding conversation stands, and with whom. */
export const OnboardingRecord = z.object({
  team: z.string(),
  /** The Slack user onboarding the workspace, and their DM with Kado. */
  user: z.string(),
  channel: z.string(),
  step: z.enum(["link", "orgs", "install", "runtime", "done"]),
  /** Organizations named but not linked yet. */
  pending: z.array(z.string()),
  updatedAt: z.string(),
});

export type OnboardingRecord = z.infer<typeof OnboardingRecord>;

/** Who a Slack person is on GitHub, proven by signing in once. */
export const SlackUserRecord = z.object({
  user: z.string(),
  login: z.string(),
  /** The workspace they signed in from; missing on older records. */
  team: z.string().optional(),
  linkedAt: z.string(),
});

export type SlackUserRecord = z.infer<typeof SlackUserRecord>;

/**
 * Who a GitHub login is in Slack because someone said so, for mentions
 * only: it proves nothing and grants nothing.
 */
export const SlackMentionRecord = z.object({
  login: z.string(),
  user: z.string(),
  team: z.string(),
  /** The Slack person who said so. */
  by: z.string(),
  at: z.string(),
});

export type SlackMentionRecord = z.infer<typeof SlackMentionRecord>;

/** How to mention a GitHub login in Slack, and how Kado knows. */
export interface SlackMention {
  readonly user: string;
  readonly how: "signed_in" | "told";
}
