import type { Intake } from "../context";
import type { WebhookPayload } from "../webhook";
import type { ProjectItemEvent } from "../../boards";
import { enteredStage } from "./events";

type ProjectFieldValue = NonNullable<
  NonNullable<WebhookPayload["changes"]>["field_value"]
>;

type BoardFieldValue = NonNullable<
  NonNullable<ProjectItemEvent["changes"]>["field_value"]
>["to"];

function boardChanges(
  fieldValue: ProjectFieldValue | undefined,
): ProjectItemEvent["changes"] {
  if (!fieldValue) {
    return undefined;
  }

  const { field_node_id } = fieldValue;
  const to: number | BoardFieldValue = fieldValue.to;

  if (typeof to === "number") {
    return undefined;
  }

  return {
    field_value: {
      ...(field_node_id !== undefined && { field_node_id }),
      ...(to !== undefined && { to }),
    },
  };
}

function boardEvent(body: WebhookPayload): ProjectItemEvent {
  const changes = boardChanges(body.changes?.field_value);

  return {
    ...(body.action !== undefined && { action: body.action }),
    ...(body.projects_v2_item && {
      projects_v2_item: body.projects_v2_item,
    }),
    ...(changes && { changes }),
  };
}

export async function onProject(
  ctx: Intake,
  body: WebhookPayload,
  deliveryId: string,
) {
  if (!body.organization || !ctx.app.serves(body.organization.login)) {
    return undefined;
  }

  await testEntries(ctx, body);

  return advanceCard(ctx, body, deliveryId);
}

async function testEntries(ctx: Intake, body: WebhookPayload) {
  const entered = (await ctx.boards?.onItemEvent(boardEvent(body))) ?? [];

  if (entered.length) {
    const sender = body.sender;
    await ctx.qa?.enteredTesting(entered, humanSender(sender));
  }
}

function humanSender(sender: WebhookPayload["sender"]) {
  return sender && sender.type !== "Bot" ? sender.login : undefined;
}

async function advanceCard(
  ctx: Intake,
  body: WebhookPayload,
  deliveryId: string,
) {
  const contentId = body.projects_v2_item?.content_node_id;
  const movedOn = await ctx.boards?.columnMovedOn(boardEvent(body));

  if (!contentId) {
    return undefined;
  }

  if (movedOn) {
    await enteredStage(ctx, contentId, movedOn);
  }

  return ctx.api.tryRelease(contentId, deliveryId);
}
