import { SLACK_SOURCE } from "./context";
import type { SlackContext } from "./context";
import type {
  IncomingRequest,
  IngressEnvelope,
  IngressReply,
} from "../../ingress";
import type { z } from "zod";
import { SlackEvent, SlackInteraction } from "./payload";
import { CoordinatorError } from "../../errors";
import type { Interaction } from "./payload";
import { loginAction } from "./actions/login";

export function verifyBody(
  ctx: SlackContext,
  request: IncomingRequest,
): Promise<IngressEnvelope | IngressReply> {
  let payload: z.infer<typeof SlackEvent>;

  try {
    if (request.body.startsWith("payload=")) {
      // A button press comes form-encoded, with its own shape.
      const action = SlackInteraction.parse(
        JSON.parse(new URLSearchParams(request.body).get("payload") ?? "{}"),
      );

      return interactionReply(ctx, action);
    }

    payload = SlackEvent.parse(JSON.parse(request.body));
  } catch {
    throw new CoordinatorError("bad_request", "body is not valid JSON");
  }

  return eventReply(ctx, payload);
}

function eventReply(
  ctx: SlackContext,
  payload: z.infer<typeof SlackEvent>,
): Promise<IngressEnvelope | IngressReply> {
  if (payload.type === "url_verification") {
    return Promise.resolve({
      reply: { status: 200, body: { challenge: payload.challenge } },
    });
  }

  if (payload.type !== "event_callback" || !payload.event_id) {
    return Promise.resolve({ reply: { status: 200, body: {} } });
  }

  return Promise.resolve({
    source: SLACK_SOURCE,
    deliveryId: payload.event_id,
    receivedAt: ctx.now().toISOString(),
    payload,
  });
}

function interactionReply(
  ctx: SlackContext,
  action: Interaction,
): Promise<IngressEnvelope | IngressReply> {
  // Logins are handled while Slack waits, never queued: the modal
  // must open within seconds of the press, and its values must not
  // sit in a queue.
  const login = loginAction(ctx, action);

  if (login) {
    return login;
  }

  if (action.type !== "block_actions" || !action.trigger_id) {
    return Promise.resolve({ reply: { status: 200, body: {} } });
  }

  return Promise.resolve({
    source: SLACK_SOURCE,
    deliveryId: `action:${action.trigger_id}`,
    receivedAt: ctx.now().toISOString(),
    payload: actionPayload(action),
  });
}

function actionPayload(action: Interaction) {
  return {
    type: "block_actions",
    team_id: action.team?.id,
    user_id: action.user?.id,
    actions: action.actions,
    ...actionLocation(action),
  };
}

function actionLocation(action: Interaction) {
  const { container = {} } = action;

  return {
    message_ts: container.message_ts,
    action_channel: action.channel?.id,
    action_thread: action.message?.thread_ts ?? container.thread_ts,
  };
}
