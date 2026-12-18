import type { SlackContext } from "./context";
import type { LinkState, SlackOnboarding } from "../onboarding";
import type { SlackInstall } from "../api";
import type { IngressEnvelope, Integration } from "../../ingress";

export async function linkUser(
  ctx: SlackContext,
  {
    signIn,
    state,
    code,
    install,
  }: {
    signIn: SlackOnboarding;
    state: LinkState;
    code: string;
    install: SlackInstall;
  },
  normalize: Integration["normalize"],
) {
  const login = await signIn.loginFor(code);
  await ctx.coordinator.putSlackUser(state.user, login, state.team);
  ctx.log({ msg: "kado.slack_user_linked", team: state.team, login });
  await signIn.linked(state.team, state.user, install.botToken);

  await resumeHeld(ctx, normalize, state.user);

  return login;
}

async function resume(
  ctx: SlackContext,
  normalize: Integration["normalize"],
  envelope: IngressEnvelope,
) {
  const task = await normalize(envelope);

  if (task) {
    await ctx.coordinator.createTask(task);
  }
}

async function resumeHeld(
  ctx: SlackContext,
  normalize: Integration["normalize"],
  user: string,
) {
  // Pick up whatever they asked for before signing in.
  for (const envelope of await ctx.coordinator.takeSlackRequests(user)) {
    await resume(ctx, normalize, envelope);
  }
}
