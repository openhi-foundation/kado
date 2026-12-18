import { z } from "zod";
import { SubmittedView } from "../logins";
import type { SlackFile } from "../../attachments";

/** A button press or modal submission, as far as Kado reads it before queueing. */
export const SlackInteraction = z.object({
  type: z.string(),
  trigger_id: z.string().optional(),
  team: z.object({ id: z.string() }).optional(),
  user: z.object({ id: z.string() }).optional(),
  actions: z
    .array(z.object({ action_id: z.string(), value: z.string().optional() }))
    .optional(),
  container: z
    .object({
      message_ts: z.string().optional(),
      thread_ts: z.string().optional(),
    })
    .optional(),
  message: z.object({ thread_ts: z.string().optional() }).optional(),
  channel: z.object({ id: z.string() }).optional(),
  view: SubmittedView.optional(),
});

/**
 * An Events API request, as far as Kado reads it before queueing; the rest
 * is kept for `normalize`.
 */
export const SlackEvent = z.looseObject({
  type: z.string().optional(),
  challenge: z.string().optional(),
  event_id: z.string().optional(),
});

// Older held messages can carry explicit nulls for unavailable file metadata.
const missingMetadata = z.null().transform(() => undefined);

const fileText = z.string().or(missingMetadata);

const sharedFile = z
  .object({
    id: fileText,
    name: fileText,
    mimetype: fileText,
    size: z.number().or(missingMetadata),
    url_private: fileText,
    url_private_download: fileText,
  } satisfies { [K in keyof SlackFile]-?: z.ZodType<SlackFile[K]> })
  .partial();

// A queued event may also be an interaction flattened by verifyBody.
export const SlackEventPayload = SlackEvent.extend({
  user_id: z.string().optional(),
  actions: SlackInteraction.shape.actions,
  message_ts: z.string().optional(),
  action_channel: z.string().optional(),
  action_thread: z.string().optional(),
  team_id: z.string().optional(),
  context_team_id: z.string().optional(),
  event: z
    .object({
      type: z.string(),
      subtype: z.string(),
      user: z.string(),
      bot_id: z.string(),
      text: z.string(),
      channel: z.string(),
      channel_type: z.string(),
      ts: z.string(),
      thread_ts: z.string(),
      files: z.array(sharedFile),
      tab: z.string(),
    })
    .partial()
    .optional(),
});

export type SlackEventPayload = z.infer<typeof SlackEventPayload>;

export type Interaction = z.infer<typeof SlackInteraction>;
