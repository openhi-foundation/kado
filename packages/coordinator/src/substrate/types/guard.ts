import { z } from "zod";
import { storedRecord } from "../../table";
import { jsonStringOf } from "./common";
import { OutboxRecord } from "./task";

/**
 * Where a held action's question was asked, and so where its answer is
 * posted: a GitHub issue or PR, or a Slack thread.
 */
export const HeldWhere = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("github"),
    installationId: z.number(),
    repository: z.string(),
    number: z.number(),
  }),
  z.object({
    kind: z.literal("slack"),
    team: z.string(),
    channel: z.string(),
    threadTs: z.string(),
  }),
]);

export type HeldWhere = z.infer<typeof HeldWhere>;

const heldSendSchema = <F extends z.ZodType>(fields: F) =>
  z.discriminatedUnion("kind", [
    /** One of Kado's tools, called by a run's agent. */
    z.object({
      kind: z.literal("tool"),
      tool: z.string(),
      input: fields,
    }),
    /** A GitHub post, sent again with its own fields where the notice went. */
    z.object({
      kind: z.literal("github"),
      installationId: z.number(),
      method: z.string(),
      path: z.string(),
      fields,
      repository: z.string().optional(),
    }),
    /** A Slack post, put back in place of the notice. */
    z.object({
      kind: z.literal("slack"),
      team: z.string(),
      channel: z.string(),
      ts: z.string(),
      fields,
    }),
    /** A run's publish (its PR, or saved work), delivered again. */
    z.object({
      kind: z.literal("redeliver"),
      outbox: OutboxRecord,
      /** The held part a person may allow; nothing else in the publish. */
      fingerprint: z.string(),
    }),
  ]);

/** A held action's own fields, sent as they were once a person allows it. */
const HeldFields = z.record(z.string(), z.json());

/** What sending a held action takes, once a person allows it (JSON-decoded). */
const StoredHeldSend = heldSendSchema(HeldFields);

const HeldSendSchema = heldSendSchema(z.record(z.string(), z.unknown()));

export type HeldSend = z.infer<typeof HeldSendSchema>;

/** Something the guard held for a person to allow or deny. */
export const HeldRecord = z.object({
  id: z.string(),
  /** The run it came from, when it came from one. */
  assignmentId: z.string().optional(),
  /** The rule that held it and why, never the value it found. */
  rule: z.string(),
  reason: z.string(),
  /** What it was, as the question showed it: "a comment on acme/app#12". */
  what: z.string(),
  where: HeldWhere.optional(),
  send: HeldSendSchema,
  createdAt: z.string(),
  /** Dropped if nobody decides by then. */
  expiresAt: z.string(),
});

export type HeldRecord = z.infer<typeof HeldRecord>;

const heldFields = storedRecord(HeldRecord.omit({ send: true }), "held action");

const storedHeldSend = jsonStringOf(StoredHeldSend);

/** A held record as stored, with what to send kept as JSON text. */
export const heldOf = (item: Parameters<typeof heldFields>[0]): HeldRecord => ({
  ...heldFields(item),
  send: storedHeldSend.decode(String(item.send)),
});
