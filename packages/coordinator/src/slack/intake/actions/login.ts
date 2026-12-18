import type { SlackContext } from "../context";
import type { Interaction } from "../payload";
import type { IngressReply } from "../../../ingress";
import { ADD_LOGIN_VIEW, ADD_LOGIN_ACTION } from "../../api";
import type { SlackLogins, ViewSubmission } from "../../logins";

/** The "Add login" button or its modal, answered at once. */
export function loginAction(
  ctx: SlackContext,
  action: Interaction,
): Promise<IngressReply> | undefined {
  const logins = ctx.logins;

  if (!logins) {
    return undefined;
  }

  if (
    action.type === "view_submission" &&
    action.view?.callback_id === ADD_LOGIN_VIEW
  ) {
    return submitLogin(ctx, logins, { ...action, type: action.type });
  }

  return openLogin(ctx, logins, action);
}

function submitLogin(
  ctx: SlackContext,
  logins: SlackLogins,
  action: ViewSubmission,
) {
  return logins
    .submit(action)
    .catch((error: unknown) => {
      ctx.log({
        msg: "kado.login_save_failed",
        error: error instanceof Error ? error.name : "unknown",
      });

      return {
        status: 200,
        body: {
          response_action: "errors",
          errors: { name: "I couldn't save it just now; try again" },
        },
      };
    })
    .then((reply) => ({ reply }));
}

function openLogin(
  ctx: SlackContext,
  logins: SlackLogins,
  action: Interaction,
) {
  const pressed = action.actions?.find((a) => a.action_id === ADD_LOGIN_ACTION);

  if (action.type === "block_actions" && pressed && action.trigger_id) {
    return launch(ctx, logins, {
      team: action.team,
      trigger: action.trigger_id,
      value: pressed.value,
    });
  }

  return undefined;
}

function launch(
  ctx: SlackContext,
  logins: SlackLogins,
  {
    team,
    trigger,
    value,
  }: { team: Interaction["team"]; trigger: string; value?: string },
) {
  return logins
    .open(team?.id ?? "", trigger, value)
    .catch((error: unknown) =>
      ctx.log({
        msg: "kado.login_modal_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    .then(() => ({ reply: { status: 200, body: {} } }));
}
