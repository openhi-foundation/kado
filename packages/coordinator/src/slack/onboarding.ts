import type { Coordinator } from "../coordinator";
import { CoordinatorError } from "../errors";
import type { GitHubApp } from "../github/app";
import type { GitHubUserSignIn } from "../github/oauth";
import { readState, signState } from "../ids";
import type { SlackAdmin } from "./admin";
import type { SlackApi, SlackInstallStore } from "./api";

/** Sign-in and install links last this long. */
const LINK_TTL_MS = 30 * 60_000;

const ORG_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** Asking for a new sign-in link, for instance after using the wrong account. */
const SIGN_IN_AGAIN =
  /\b(sign(ed)?|log(ged)?)[ -]?in\b|\bwrong (account|login|user)\b|\b(new|the) link\b|\blink again\b/i;

/**
 * The organization names in a reply, or undefined when it reads as a
 * sentence rather than a list: names separated by commas, spaces or "and".
 */
export const orgNames = (text: string): Array<string> | undefined => {
  if (text.includes("?")) return undefined;
  const words = text
    .split(/[\s,]+/)
    .map((w) => w.replace(/^[`*_]+|[`*_.]+$/g, ""))
    .filter((w) => w && w.toLowerCase() !== "and");
  if (words.length === 0 || !words.every((w) => ORG_NAME.test(w))) {
    return undefined;
  }
  // Without commas, a long run of words is a sentence, not a list.
  if (!text.includes(",") && words.length > 3) return undefined;
  return [...new Set(words.map((w) => w.toLowerCase()))];
};

/** What a signed link stands for when GitHub sends someone back. */
export type LinkState =
  | { kind: "link"; team: string; user: string }
  | { kind: "install"; team: string; user: string; org: string; login: string };

/**
 * Setting a workspace up in Slack, without the CLI: whoever installs the app
 * signs in to GitHub, names the organizations the workspace is for, and
 * installs the Kado App on each. Installing it is the proof: only an
 * organization's owners can. One organization belongs to one workspace.
 */
/**
 * What a personal account needs to know: assigning Kado takes an invite on
 * each repository, and project boards need an organization, which GitHub
 * apps can't reach on a personal account.
 */
export const personalNote = (account: string, kado: string) =>
  `*${account}* is a personal account. To assign issues to Kado, invite *${kado}* as a collaborator on each repository you want it in. Project boards on personal accounts are out of reach for GitHub apps, so card moves and board check-ins come with an organization: when you move your repositories to one, tell me and I'll bring your settings along.`;

export class SlackOnboarding {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly api: SlackApi,
    private readonly github: GitHubApp,
    private readonly signIn: GitHubUserSignIn,
    /** Signs the links' state; any server-side secret. */
    private readonly stateKey: string,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly now: () => number = Date.now,
    /** Tells the Kado team a new organization needs machines. */
    private readonly admin?: SlackAdmin,
  ) {}

  /** A GitHub sign-in link for a Slack person. */
  public signInLink(team: string, user: string): string {
    return this.signIn.url(
      signState(
        this.stateKey,
        { kind: "link", team, user },
        this.now() + LINK_TTL_MS,
      ),
    );
  }

  /** Who signed in, from a GitHub callback's code. */
  public loginFor(code: string): Promise<string> {
    return this.signIn.login(code);
  }

  /** The state a GitHub callback carries, if Kado signed it and it's current. */
  public state(token: string | undefined): LinkState | undefined {
    return readState(this.stateKey, token, this.now()) as LinkState | undefined;
  }

  /** The workspace was just installed: greet whoever installed it. */
  public async start(team: string, user: string, token: string) {
    const existing = await this.coordinator.getSlackWorkspace(team);
    if (!existing) {
      await this.coordinator.putSlackWorkspace(team, { owners: [] });
    }
    if ((existing?.owners.length ?? 0) > 0) return;
    const { channel } = await this.api.call<{ channel: { id: string } }>(
      "conversations.open",
      token,
      { users: user },
    );
    await this.coordinator.putOnboarding({
      team,
      user,
      channel: channel.id,
      step: "link",
      pending: [],
    });
    await this.say(
      token,
      channel.id,
      `Thanks for adding me. I work on GitHub repositories for the organizations, or personal accounts, this workspace is linked to. First, <${this.signInLink(team, user)}|sign in to GitHub> so I know who you are.`,
    );
  }

  /** Someone linked their GitHub login; carry on if they're onboarding. */
  public async linked(team: string, user: string, token: string) {
    const record = await this.coordinator.getOnboarding(team);
    if (!record || record.user !== user || record.step !== "link") return;
    await this.coordinator.putOnboarding({ ...record, step: "orgs" });
    await this.say(
      token,
      record.channel,
      "Which GitHub accounts is this workspace for? Name your organizations, or your own username if your repositories are on your personal account, separated by commas, like `my-org, my-other-org`.",
    );
  }

  /**
   * A DM from the person onboarding, while they're naming organizations.
   * Returns whether onboarding handled it.
   */
  public async message(
    team: string,
    user: string,
    channel: string,
    text: string,
    login: string,
    token: string,
  ): Promise<boolean> {
    const record = await this.coordinator.getOnboarding(team);
    if (
      !record ||
      record.user !== user ||
      record.channel !== channel ||
      !["orgs", "install"].includes(record.step)
    ) {
      return false;
    }
    if (SIGN_IN_AGAIN.test(text)) {
      // Starting over: organizations named under the old login wait no more.
      await this.coordinator.putOnboarding({
        ...record,
        step: "link",
        pending: [],
      });
      await this.say(
        token,
        channel,
        `You're signed in as *${login}*. To use another GitHub account, <${this.signInLink(team, user)}|sign in again>.`,
      );
      return true;
    }
    const orgs = orgNames(text);
    if (!orgs) {
      await this.say(
        token,
        channel,
        `I'm waiting for the GitHub organizations or personal account this workspace is for, separated by commas, like \`my-org, my-other-org\`. You're signed in as *${login}*; to use another account, say \`sign in again\`.`,
      );
      return true;
    }
    const lines: Array<string> = [];
    const pending = new Set(record.pending);
    for (const org of orgs) {
      const kind = await this.accountKind(org);
      if (!kind) {
        lines.push(
          `• I can't find a GitHub organization or account called *${org}*.`,
        );
        continue;
      }
      // A personal account is its owner's alone to link.
      if (kind === "User" && org.toLowerCase() !== login.toLowerCase()) {
        lines.push(
          `• *${org}* is someone's personal account; only ${org} can link it.`,
        );
        continue;
      }
      const owner = await this.coordinator.getOrgLink(org);
      if (owner && owner.team !== team) {
        lines.push(`• *${org}* belongs to another workspace already.`);
        continue;
      }
      if (owner) {
        lines.push(`• *${org}* is already linked here.`);
        continue;
      }
      let installed = false;
      try {
        await this.github.installationFor(org);
        installed = true;
      } catch {
        installed = false;
      }
      if (installed) {
        if (await this.isOwner(org, login, kind)) {
          await this.link(org, team, login);
          lines.push(`• *${org}* is linked to this workspace.`);
          if (kind === "User") {
            lines.push(personalNote(org, this.github.accountLogin));
          }
        } else {
          lines.push(
            `• *${org}* has Kado installed, but only one of its owners can link it. Ask an owner to sign in and name it here.`,
          );
        }
        continue;
      }
      pending.add(org);
      lines.push(
        `• *${org}*: <${this.installLink(team, user, org, login)}|install Kado on ${org}>. Only an owner of ${org} can.`,
      );
    }
    // Done once something is linked and nothing is waiting on an install;
    // until then the workspace can't direct any work.
    const linkedAny =
      ((await this.coordinator.getSlackWorkspace(team))?.owners.length ?? 0) >
      0;
    const step = pending.size > 0 ? "install" : linkedAny ? "runtime" : "orgs";
    await this.coordinator.putOnboarding({
      ...record,
      pending: [...pending],
      step,
    });
    if (step === "orgs") {
      lines.push("", "Name another organization or account when you're ready.");
    }
    await this.say(token, channel, lines.join("\n"));
    if (step === "runtime") await this.needsRuntime(team, token, channel);
    return true;
  }

  /**
   * GitHub sent someone back after installing the App: link the
   * organization it was installed on, if that's the one the link was for.
   */
  public async installed(
    state: Extract<LinkState, { kind: "install" }>,
    installationId: string,
    token: string,
  ): Promise<string> {
    const installation = await this.github.appRequest<{
      id?: number;
      account: { login: string; type?: string };
    }>("GET", `/app/installations/${encodeURIComponent(installationId)}`);
    const org = installation.account.login.toLowerCase();
    if (org !== state.org.toLowerCase()) {
      throw new CoordinatorError(
        "bad_request",
        `Kado was installed on ${installation.account.login}, not ${state.org}`,
      );
    }
    const personal = installation.account.type === "User";
    if (personal && org !== state.login.toLowerCase()) {
      throw new CoordinatorError(
        "bad_request",
        `${installation.account.login} is a personal account; only its owner can link it`,
      );
    }
    if (
      !personal &&
      !(await this.isOwner(
        org,
        state.login,
        "Organization",
        installation.id ?? Number(installationId),
      ))
    ) {
      throw new CoordinatorError(
        "forbidden",
        `only an owner of ${installation.account.login} can link it`,
      );
    }
    await this.link(org, state.team, state.login);
    const record = await this.coordinator.getOnboarding(state.team);
    if (record) {
      const pending = record.pending.filter((o) => o !== org);
      await this.coordinator.putOnboarding({
        ...record,
        pending,
        step: pending.length > 0 ? "install" : "runtime",
      });
      await this.say(
        token,
        record.channel,
        [
          `Kado is installed on *${org}* and linked to this workspace.`,
          ...(personal ? [personalNote(org, this.github.accountLogin)] : []),
        ].join("\n"),
      );
      if (pending.length === 0) {
        await this.needsRuntime(state.team, token, record.channel);
      }
    }
    return org;
  }

  private async link(org: string, team: string, login: string) {
    await this.coordinator.linkOrg(org, team, login);
    this.github.serveLinked([org]);
    const workspace = await this.coordinator.getSlackWorkspace(team);
    const pool = await this.coordinator.pools.forOwner(org);
    await this.admin?.notify(
      `*${workspace?.name ?? team}* linked *${org}* (by ${login}). ${
        pool
          ? `It runs on the *${pool}* pool.`
          : `It has no pool yet; assign one with \`kado pool assign ${org} <pool>\` when they're in.`
      }`,
    );
    this.log({ msg: "kado.org_linked", org, team, login });
  }

  /**
   * Whether a name is a GitHub organization or a person's account. Unsure
   * (GitHub erred) counts as an organization; the install link still only
   * works for its owners.
   */
  private async accountKind(
    name: string,
  ): Promise<"Organization" | "User" | undefined> {
    try {
      return await this.github.accountType(name);
    } catch {
      return "Organization";
    }
  }

  private async isOwner(
    org: string,
    login: string,
    kind: "Organization" | "User",
    installationId?: number,
  ): Promise<boolean> {
    if (kind === "User") return org.toLowerCase() === login.toLowerCase();
    try {
      const membership = await this.github.request<{
        role?: string;
        state?: string;
      }>(
        installationId ?? (await this.github.installationFor(org)),
        "GET",
        `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
      );
      return membership.role === "admin" && membership.state === "active";
    } catch {
      return false;
    }
  }

  private installLink(team: string, user: string, org: string, login: string) {
    const state = signState(
      this.stateKey,
      { kind: "install", team, user, org, login },
      this.now() + LINK_TTL_MS,
    );
    return `${this.github.webUrl}/apps/${this.github.slug}/installations/new?state=${encodeURIComponent(state)}`;
  }

  /**
   * The organizations are linked; Kado needs machines before anything
   * else. Already has some: done. Otherwise say how to get them, tell the
   * Kado team, and wait; the scheduled backstop moves on once they come.
   */
  private async needsRuntime(team: string, token: string, channel: string) {
    const workspace = await this.coordinator.getSlackWorkspace(team);
    const owners = workspace?.owners ?? [];
    if (await this.coordinator.runtimeFor(owners)) {
      await this.connected(team, token, channel);
      return;
    }
    await this.say(token, channel, runtimeSteps(owners));
    await this.admin?.notify(
      `*${workspace?.name ?? team}* finished linking ${owners.map((o) => `*${o}*`).join(", ")} and needs machines. Give it a pool with \`kado pool assign ${owners[0]} <pool>\`.`,
    );
  }

  /** A runtime arrived: onboarding moves on to boards and repositories. */
  public async connected(team: string, token: string, channel: string) {
    const record = await this.coordinator.getOnboarding(team);
    if (record) {
      await this.coordinator.putOnboarding({ ...record, step: "done" });
    }
    await this.say(token, channel, CONNECTED);
  }

  private async say(token: string, channel: string, text: string) {
    await this.api.call("chat.postMessage", token, { channel, text });
  }
}

/** How a workspace gets machines, in plain words. */
export const runtimeSteps = (owners: ReadonlyArray<string>) =>
  [
    `Next, Kado needs machines to work on before it can do anything for ${owners.join(", ")}. Two ways:`,
    `• *Connect a laptop:* install the Kado CLI, run \`kado worker enroll\`, then \`kado worker set --conversations ${owners[0] ?? "<org>"}\`. It works while the laptop is on.`,
    "• *Machines from the Kado team:* I've let them know you're ready.",
    "I'll tell you here as soon as one is connected. Questions? Say `help`.",
  ].join("\n");

const CONNECTED = [
  "You're connected. Mention me in a channel with a request and a repository, like `@Kado fix the README in my-org/my-repo`, or DM me.",
  "To give a channel a default repository, say `@Kado use my-org/my-repo here` in it.",
  "Ask me `what are you working on?` any time, or say `help` to reach the Kado team.",
  "Next, tell me which boards to follow and which repositories to set up, here in this DM, and I'll get them ready with you.",
].join("\n");

/**
 * Workspaces waiting at the machines step whose pool or laptop has come:
 * finish their onboarding. Run by the scheduled backstop. Returns how many.
 */
export const connectWaitingWorkspaces = async (
  coordinator: Coordinator,
  installs: SlackInstallStore,
  api: SlackApi,
): Promise<number> => {
  let connected = 0;
  for (const record of await coordinator.listOnboardings()) {
    if (record.step !== "runtime") continue;
    const workspace = await coordinator.getSlackWorkspace(record.team);
    if (!workspace || !(await coordinator.runtimeFor(workspace.owners))) {
      continue;
    }
    const install = await installs.get(record.team);
    if (!install) continue;
    await coordinator.putOnboarding({ ...record, step: "done" });
    await api.call("chat.postMessage", install.botToken, {
      channel: record.channel,
      text: CONNECTED,
    });
    connected++;
  }
  return connected;
};
