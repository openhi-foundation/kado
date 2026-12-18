import { errorMessage } from "../substrate/utils/strings";
import type { HeldRecord } from "../substrate/types/guard";
import { newId } from "../ids";
import {
  answeredInPlace,
  heldRepositories,
  checkAccess,
} from "./policy/held-access";
import type { HeldDecider } from "./policy/held-access";
import { askHeld, logAskFailure } from "./policy/question";
import { replay, isSenderFactory } from "./policy/replay";
import type { HeldStore, HeldSenders, SenderFactory } from "./policy/replay";
import { heldEvent, logHold } from "./policy/held-events";
import type { PendingHold } from "./policy/held-events";
import { withOutboundAllowed } from "./policy/allowance";
import { HOLD_MS } from "./policy/notices";
import type { OutboundGate } from "./policy/notices";

export type { HeldSenders, HeldDecider };

export type { HeldPlace } from "./policy/held-access";

export { answeredInPlace, heldRepositories };

/** What came of a person's answer. */
export interface HeldAnswer {
  readonly text: string;
  readonly sent: boolean;
  /** What it was: a Slack post is put back in place of its notice. */
  readonly kind?: HeldRecord["send"]["kind"];
}

/**
 * What the guard held, waiting for a person: kept with what sending it
 * takes, asked about where the run lives, and sent or dropped on the
 * answer. Nobody answering within 30 minutes drops it.
 */
export class HeldActions implements OutboundGate {
  /** The Kado account's login on GitHub, for the notice's command. */
  public githubLogin?: string;

  public constructor(
    private readonly coordinator: HeldStore,
    /** Built when first needed: the GitHub App's settings load lazily. */
    private readonly sendersOf: HeldSenders | SenderFactory = {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async senders(): Promise<HeldSenders> {
    const senders = isSenderFactory(this.sendersOf)
      ? await this.sendersOf()
      : this.sendersOf;

    if (senders.github) {
      this.githubLogin ??= senders.github.accountLogin;
    }

    return senders;
  }

  /** The outbound scan's half: the notice is already posted. */
  public async held(record: PendingHold): Promise<void> {
    const at = this.now();
    logHold(record);
    await this.coordinator.guard.putHeld({
      ...record,
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + HOLD_MS).toISOString(),
    });
    await heldEvent(this.coordinator.guard, record, { what: "hold" });
  }

  /**
   * Hold an action and ask about it where the run lives. Returns what the
   * agent (or caller) is told.
   */
  public async hold(
    record: Omit<PendingHold, "id">,
    /** False when the caller posts its own notice where the run lives. */
    options: { readonly ask?: boolean } = {},
  ): Promise<{ id: string; told: string }> {
    const id = newId("hld");
    await this.held({ ...record, id });

    if (record.where && options.ask !== false) {
      const { where, what, reason } = record;
      await this.senders()
        .then((senders) =>
          askHeld(
            where,
            { id, what, reason },
            { senders, githubLogin: this.githubLogin },
          ),
        )
        .catch((error: unknown) => logAskFailure(id, errorMessage(error)));
    }

    return {
      id,
      told: `Held: ${record.reason} A person decides whether it's sent; if nobody does within 30 minutes it's dropped. Carry on without it, and don't send it another way.`,
    };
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
    const record = await this.coordinator.guard.getHeld(id);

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

    const taken = await this.coordinator.guard.takeHeld(id);

    if (!taken) {
      return {
        text: `Nothing is held as ${id}; it was decided already.`,
        sent: false,
      };
    }

    return this.resolve(taken, allow, by);
  }

  private async resolve(
    taken: HeldRecord,
    allow: boolean,
    by: HeldDecider,
  ): Promise<HeldAnswer> {
    const kind = taken.send.kind;
    const expired = Date.parse(taken.expiresAt) <= this.now().getTime();

    if (expired || !allow) {
      await heldEvent(this.coordinator.guard, taken, { what: "dropped", by });

      return {
        text: expired
          ? `That ${taken.what} waited more than 30 minutes, so it was dropped.`
          : `Dropped the ${taken.what}.`,
        sent: false,
        kind,
      };
    }

    await withOutboundAllowed(async () =>
      replay(this.coordinator, await this.senders(), { record: taken, by }),
    );
    await heldEvent(this.coordinator.guard, taken, { what: "allowed", by });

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

    if (by.guest) {
      return "Guests can't decide on what Kado held.";
    }

    if (!by.login) {
      return "Only someone signed in to GitHub through Kado can decide on that.";
    }

    return this.checkRepositories(record, by.login);
  }

  private async checkRepositories(record: HeldRecord, login: string) {
    const run = record.assignmentId
      ? await this.coordinator.getAssignment(record.assignmentId)
      : undefined;

    const repositories = heldRepositories(record, run?.repository);

    if (!repositories.length) {
      return undefined;
    }

    const access = (await this.senders()).access;

    return checkAccess(repositories, access, login);
  }
}
