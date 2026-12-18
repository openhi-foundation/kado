import { SecretName } from "@kado/protocol";
import { z } from "zod";
import type { Coordinator } from "../coordinator";
import type { IngressReply } from "../ingress";
import type { SecretStore } from "../secrets";
import { ADD_LOGIN_VIEW, type SlackApi, type SlackInstallStore } from "./api";

/** Where an "Add login" button was pressed, carried through the modal. */
const LoginContext = z.object({
  owner: z.string(),
  repo: z.string(),
  channel: z.string(),
  threadTs: z.string(),
});
type LoginContext = z.infer<typeof LoginContext>;

const parseContext = (value: string | undefined): LoginContext | undefined => {
  try {
    const parsed = LoginContext.safeParse(JSON.parse(value ?? ""));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Not one of Kado's buttons.
  }
  return undefined;
};

/** What Slack sends when someone submits a modal, as far as Kado reads it. */
export const SubmittedView = z.object({
  callback_id: z.string().optional(),
  private_metadata: z.string().optional(),
  state: z
    .object({
      values: z
        .record(
          z.string(),
          z.record(
            z.string(),
            z.object({ value: z.string().nullable().optional() }),
          ),
        )
        .optional(),
    })
    .optional(),
});

export interface ViewSubmission {
  readonly type: "view_submission";
  readonly team?: { id: string };
  readonly user?: { id: string };
  readonly view?: z.infer<typeof SubmittedView>;
}

const input = (
  block: string,
  label: string,
  hint: string,
  optional = false,
) => ({
  type: "input",
  block_id: block,
  optional,
  label: { type: "plain_text", text: label },
  hint: { type: "plain_text", text: hint },
  element: { type: "plain_text_input", action_id: "value" },
});

/** The modal: what it's called, what it's for, and its values. */
export const addLoginView = (context: LoginContext) => ({
  type: "modal",
  callback_id: ADD_LOGIN_VIEW,
  private_metadata: JSON.stringify(context),
  title: { type: "plain_text", text: "Add a login" },
  submit: { type: "plain_text", text: "Save" },
  close: { type: "plain_text", text: "Cancel" },
  blocks: [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `A login ${context.owner}'s QA runs may use. Kado keeps it in its secret store, shows it to nobody, and takes it out of anything it posts.`,
      },
    },
    input(
      "name",
      "Name",
      "Lowercase letters, digits and dashes, such as staging-admin",
    ),
    input("description", "What it's for", "Such as: admin on staging", true),
    input("url", "Where to sign in", "The sign-in page's URL", true),
    input("username", "Username", "Use a test account, never a real person's"),
    input("password", "Password", "Never shown again"),
  ],
});

/**
 * Logins added from Slack: the "Add login" button opens a modal, and its
 * submission is stored once the person is checked. Both happen while Slack
 * waits, so the values never sit in a queue: a modal must open within
 * three seconds of the press, and the submission is answered in place.
 */
export class SlackLogins {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly installs: SlackInstallStore,
    private readonly api: SlackApi,
    private readonly secrets: SecretStore,
    /** Whether a GitHub login is a member who can write to the repository. */
    private readonly canWrite: (
      owner: string,
      repo: string,
      login: string,
    ) => Promise<boolean>,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  /** The button was pressed: open the modal. */
  public async open(
    team: string,
    triggerId: string,
    value: string | undefined,
  ): Promise<void> {
    const context = parseContext(value);
    const install = await this.installs.get(team);
    if (!context || !install) return;
    await this.api.call("views.open", install.botToken, {
      trigger_id: triggerId,
      view: JSON.stringify(addLoginView(context)),
    });
  }

  /**
   * The modal was submitted: check who it is, store the login, and say so
   * in the thread by name. Errors go back into the modal; values never
   * appear in a reply or a log.
   */
  public async submit(payload: ViewSubmission): Promise<IngressReply["reply"]> {
    const errors = (fields: Record<string, string>) => ({
      status: 200,
      body: { response_action: "errors", errors: fields },
    });
    const view = payload.view;
    const context = parseContext(view?.private_metadata);
    const team = payload.team?.id;
    const user = payload.user?.id;
    if (!context || !team || !user || view?.callback_id !== ADD_LOGIN_VIEW) {
      return { status: 200, body: {} };
    }
    const values = view.state?.values ?? {};
    const value = (block: string) => (values[block]?.value?.value ?? "").trim();

    const name = value("name").toLowerCase();
    if (!SecretName.safeParse(name).success) {
      return errors({
        name: "Lowercase letters, digits and dashes, up to 40",
      });
    }
    const username = value("username");
    const password = value("password");
    if (!username) return errors({ username: "Needed" });
    if (!password) return errors({ password: "Needed" });

    // Only someone who could change the repository adds logins for it,
    // and only for an organization this workspace serves.
    const workspace = await this.coordinator.getSlackWorkspace(team);
    const login = (await this.coordinator.getSlackUser(user))?.login;
    const served = (workspace?.owners ?? []).some(
      (o) => o.toLowerCase() === context.owner.toLowerCase(),
    );
    if (
      !served ||
      !login ||
      !(await this.canWrite(context.owner, context.repo, login))
    ) {
      this.log({
        msg: "kado.login_refused",
        owner: context.owner,
        user,
        reason: !served ? "not served" : !login ? "not signed in" : "no write",
      });
      return errors({
        name: !login
          ? "Sign in to Kado with GitHub first: DM me and I'll send the link"
          : `Only members who can write to ${context.owner}/${context.repo} can add logins`,
      });
    }

    const description = [value("description"), value("url")]
      .filter(Boolean)
      .join(", sign in at ");
    await this.secrets.set(context.owner, name, {
      description,
      fields: { username, password },
      createdBy: login,
    });
    this.log({ msg: "kado.login_saved", owner: context.owner, name, login });
    const install = await this.installs.get(team);
    if (install) {
      await this.api
        .call("chat.postMessage", install.botToken, {
          channel: context.channel,
          thread_ts: context.threadTs,
          text: `Saved the login *${name}* for ${context.owner}, from <@${user}>. QA runs can use it now; mention me to test again.`,
        })
        .catch(() => undefined);
    }
    return { status: 200, body: {} };
  }
}
