import type {
  AssignmentRecord,
  Coordinator,
  HeldRecord,
  HeldWhere,
} from "../coordinator";
import type { GitHubApp } from "../github/app";
import { atLeast, type Permission } from "../github/oauth";
import { newId } from "../ids";
import { targetsOf } from "./guard";
import { ownerOf, securityLog } from "./log";
import {
  githubNotice,
  HOLD_MS,
  slackNotice,
  withOutboundAllowed,
  type OutboundGate,
} from "./outbound";
import type { SlackApi } from "../slack/api";

/** How Kado sends what a person allowed, and where it asks. */
export interface HeldSenders {
  readonly github?: GitHubApp;
  readonly slack?: {
    readonly api: SlackApi;
    /** A workspace's bot token, never stored with what was held. */
    readonly token: (team: string) => Promise<string | undefined>;
  };
  /** A person's access to a repository, as Kado's GitHub App sees it. */
  readonly access?: {
    permission(owner: string, repo: string, login: string): Promise<Permission>;
  };
  /** Run one of Kado's tools for a run, past the guard. */
  readonly tool?: (
    name: string,
    input: Record<string, unknown>,
    assignment: AssignmentRecord,
  ) => Promise<unknown>;
}

/** Text as Slack sections, which hold at most 3,000 characters each. */
const textSections = (text: string) =>
  (text.match(/[\s\S]{1,3000}/g) ?? [""]).slice(0, 50).map((part) => ({
    type: "section",
    text: { type: "mrkdwn", text: part || " " },
  }));

/** What came of a person's answer. */
export interface HeldAnswer {
  readonly text: string;
  readonly sent: boolean;
  /** What it was: a Slack post is put back in place of its notice. */
  readonly kind?: HeldRecord["send"]["kind"];
}

/** Where a person answered: the issue or PR, or the Slack message. */
export type HeldPlace =
  | {
      readonly kind: "github";
      readonly repository: string;
      readonly number: number;
    }
  | {
      readonly kind: "slack";
      readonly channel: string;
      /** The pressed message. */
      readonly messageTs?: string;
      /** The thread it's in, when it's in one. */
      readonly threadTs?: string;
    };

/** Who decided, as the surface they answered on knows them. */
export interface HeldDecider {
  /** Their GitHub login, when they've signed in. */
  readonly login?: string;
  /** The Slack workspace they pressed the button in. */
  readonly team?: string;
  /** Where they answered; an answer anywhere else is refused. */
  readonly at?: HeldPlace;
  /** A Slack guest, a bot, or someone from another workspace. */
  readonly guest?: boolean;
}

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * Whether an answer came from where the question was asked: the held
 * action's own issue or PR, or its Slack thread (a held Slack post is
 * answered on its own notice). An injected run can't get an allow from a
 * comment it provoked somewhere else.
 */
export const answeredInPlace = (
  record: Pick<HeldRecord, "where" | "send">,
  at: HeldPlace | undefined,
): boolean => {
  if (!at) return false;
  const where = record.where;
  if (at.kind === "github") {
    return (
      where?.kind === "github" &&
      same(where.repository, at.repository) &&
      where.number === at.number
    );
  }
  if (record.send.kind === "slack") {
    return (
      at.channel === record.send.channel && at.messageTs === record.send.ts
    );
  }
  if (where?.kind !== "slack" || where.channel !== at.channel) return false;
  if (where.threadTs === "dm") return true;
  return (at.threadTs ?? at.messageTs) === where.threadTs;
};

/**
 * The repositories a held action writes to, whose write access deciding
 * on it takes: every one a tool names, a GitHub post's own, and the run's.
 */
export const heldRepositories = (
  record: Pick<HeldRecord, "where" | "send">,
  runRepository?: string,
): Array<string> => {
  const found: Array<string> = [];
  const add = (r: string | undefined) => {
    if (r && !found.some((f) => same(f, r))) found.push(r);
  };
  if (record.send.kind === "tool") targetsOf(record.send.input).forEach(add);
  if (record.send.kind === "github") {
    const m = /^\/repos\/([^/]+)\/([^/]+)/.exec(record.send.path);
    if (m) add(`${m[1]}/${m[2]}`);
  }
  if (record.where?.kind === "github") add(record.where.repository);
  add(runRepository);
  return found;
};

/**
 * What the guard held, waiting for a person: kept with what sending it
 * takes, asked about where the run lives, and sent or dropped on the
 * answer. Nobody answering within 30 minutes drops it.
 */
export class HeldActions implements OutboundGate {
  /** The Kado account's login on GitHub, for the notice's command. */
  public githubLogin?: string;

  public constructor(
    private readonly coordinator: Coordinator,
    /** Built when first needed: the GitHub App's settings load lazily. */
    private readonly sendersOf: HeldSenders | (() => Promise<HeldSenders>) = {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async senders(): Promise<HeldSenders> {
    const senders =
      typeof this.sendersOf === "function"
        ? await this.sendersOf()
        : this.sendersOf;
    if (senders.github) this.githubLogin ??= senders.github.accountLogin;
    return senders;
  }

  /** The outbound scan's half: the notice is already posted. */
  public async held(
    record: Omit<HeldRecord, "createdAt" | "expiresAt">,
  ): Promise<void> {
    const at = this.now();
    // Every hold, from the guard or the outbound scan, is one line here.
    const owner =
      record.where?.kind === "github"
        ? ownerOf(record.where.repository)
        : record.where?.kind === "slack"
          ? record.where.team || undefined
          : undefined;
    const line = {
      rule: record.rule,
      what: record.what,
      ...(owner ? { owner } : {}),
      ...(record.assignmentId ? { assignmentId: record.assignmentId } : {}),
    };
    securityLog({ msg: "kado.guard", decision: "hold", ...line });
    if (record.rule === "decoy") {
      securityLog({ msg: "kado.decoy_hit", ...line });
    }
    await this.coordinator.putHeld({
      ...record,
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + HOLD_MS).toISOString(),
    });
    if (record.assignmentId) {
      await this.event(record.assignmentId, "hold", record);
    }
  }

  /**
   * Hold an action and ask about it where the run lives. Returns what the
   * agent (or caller) is told.
   */
  public async hold(
    record: Omit<HeldRecord, "id" | "createdAt" | "expiresAt">,
    /** False when the caller posts its own notice where the run lives. */
    options: { readonly ask?: boolean } = {},
  ): Promise<{ id: string; told: string }> {
    const id = newId("hld");
    await this.held({ ...record, id });
    if (record.where && options.ask !== false) {
      await this.ask(record.where, id, record.what, record.reason).catch(
        (error: unknown) =>
          console.log(
            JSON.stringify({
              msg: "kado.held_ask_failed",
              id,
              error: error instanceof Error ? error.message : String(error),
            }),
          ),
      );
    }
    return {
      id,
      told: `Held: ${record.reason} A person decides whether it's sent; if nobody does within 30 minutes it's dropped. Carry on without it, and don't send it another way.`,
    };
  }

  /** Post the question where the run lives. */
  private async ask(
    where: HeldWhere,
    id: string,
    what: string,
    reason: string,
  ): Promise<void> {
    const senders = await this.senders();
    await withOutboundAllowed(async () => {
      if (where.kind === "github" && senders.github) {
        await senders.github.request(
          where.installationId,
          "POST",
          `/repos/${where.repository}/issues/${where.number}/comments`,
          {
            body: githubNotice(id, what, reason, this.githubLogin)
              .replace("before posting it", "before sending it")
              .replace("to post it as written", "to send it"),
          },
          where.repository.split("/")[1],
        );
      } else if (where.kind === "slack" && senders.slack) {
        const token = await senders.slack.token(where.team);
        if (!token) return;
        const notice = slackNotice(id, what, reason);
        await senders.slack.api.call("chat.postMessage", token, {
          channel: where.channel,
          ...(where.threadTs && where.threadTs !== "dm"
            ? { thread_ts: where.threadTs }
            : {}),
          text: notice.text,
          blocks: JSON.stringify(notice.blocks),
        });
      }
    });
  }

  /**
   * A person allowed or denied a held action. Returns what to tell them,
   * and whether it was sent. Each is decided once: a second answer finds
   * it gone.
   */
  public async decide(
    id: string,
    allow: boolean,
    by: HeldDecider,
  ): Promise<HeldAnswer> {
    const record = await this.coordinator.getHeld(id);
    if (!record) {
      return {
        text: `Nothing is held as ${id}; it was decided already, or it's gone.`,
        sent: false,
      };
    }
    const refused = await this.mayDecide(record, by);
    if (refused) {
      return { text: refused, sent: false, kind: record.send.kind };
    }
    const taken = await this.coordinator.takeHeld(id);
    if (!taken) {
      return {
        text: `Nothing is held as ${id}; it was decided already.`,
        sent: false,
      };
    }
    const kind = taken.send.kind;
    const expired = Date.parse(taken.expiresAt) <= this.now().getTime();
    if (expired || !allow) {
      if (taken.assignmentId) {
        await this.event(taken.assignmentId, "dropped", taken, by);
      }
      return {
        text: expired
          ? `That ${taken.what} waited more than 30 minutes, so it was dropped.`
          : `Dropped the ${taken.what}.`,
        sent: false,
        kind,
      };
    }
    await withOutboundAllowed(() => this.send(taken, by));
    if (taken.assignmentId) {
      await this.event(taken.assignmentId, "allowed", taken, by);
    }
    return { text: `Sent the ${taken.what}.`, sent: true, kind };
  }

  /**
   * Why `by` may not decide on `record`, or undefined when they may: only
   * where it was asked, only a signed-in person who isn't a Slack guest,
   * and only with write access to every repository it writes to. The
   * same holds for Deny, so nobody outside can drop a team's posts.
   */
  private async mayDecide(
    record: HeldRecord,
    by: HeldDecider,
  ): Promise<string | undefined> {
    if (!answeredInPlace(record, by.at)) {
      return "Answer where Kado asked: on the held action's own issue or PR, or in its Slack thread.";
    }
    if (by.guest) return "Guests can't decide on what Kado held.";
    if (!by.login) {
      return "Only someone signed in to GitHub through Kado can decide on that.";
    }
    const run = record.assignmentId
      ? await this.coordinator.getAssignment(record.assignmentId)
      : undefined;
    const repositories = heldRepositories(record, run?.repository);
    if (!repositories.length) return undefined;
    const access = (await this.senders()).access;
    if (!access) return "Kado can't check who may decide on that here.";
    for (const repository of repositories) {
      const [owner, repo] = repository.split("/");
      const permission = await access
        .permission(owner, repo, by.login)
        .catch((): Permission => "none");
      if (!atLeast(permission, "write")) {
        return `Only someone who can write to ${repository} can decide on that.`;
      }
    }
    return undefined;
  }

  private async send(record: HeldRecord, by: HeldDecider): Promise<void> {
    const send = record.send;
    const senders = await this.senders();
    switch (send.kind) {
      case "tool": {
        const assignment = record.assignmentId
          ? await this.coordinator.getAssignment(record.assignmentId)
          : undefined;
        if (!assignment || !senders.tool) {
          throw new Error("the run that asked for it is gone");
        }
        await senders.tool(send.tool, send.input, assignment);
        return;
      }
      case "github":
        if (!senders.github) throw new Error("GitHub isn't connected");
        await senders.github.request(
          send.installationId,
          send.method,
          send.path,
          send.fields,
          send.repository,
        );
        return;
      case "slack": {
        const team = send.team || by.team || "";
        const token = await senders.slack?.token(team);
        if (!token || !senders.slack) {
          throw new Error("Slack isn't connected");
        }
        await senders.slack.api.call("chat.update", token, {
          channel: send.channel,
          ts: send.ts,
          text: String(send.fields.text ?? ""),
          // Its own blocks, or its text in sections, in place of the
          // notice's buttons.
          blocks:
            typeof send.fields.blocks === "string"
              ? send.fields.blocks
              : JSON.stringify(textSections(String(send.fields.text ?? ""))),
        });
        return;
      }
      case "redeliver":
        await this.coordinator.allowOutbound(send.outbox, send.fingerprint);
        return;
    }
  }

  private async event(
    assignmentId: string,
    what: "hold" | "allowed" | "dropped",
    record: Pick<HeldRecord, "id" | "rule" | "reason" | "send">,
    by?: HeldDecider,
  ) {
    await this.coordinator
      .recordGuardEvent(assignmentId, {
        verdict: what,
        held: record.id,
        rule: record.rule,
        reason: record.reason,
        action:
          record.send.kind === "tool" ? record.send.tool : record.send.kind,
        ...(by?.login ? { decidedBy: by.login } : {}),
      })
      .catch(() => undefined);
  }
}
