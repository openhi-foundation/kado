import {
  awaitingReview,
  isRunFinal,
  outcomesOf,
  pendingDecision,
  resolveWorkflow,
  roleHolders,
  roleName,
  stepOf,
  type BoardSettings,
  type DeliveryFlags,
  type OrgWorkflows,
  type WorkflowProvider,
  type WorkflowRunRecord,
  clip,
} from "@kado/protocol";
import {
  WorkflowRunner,
  type RunEffects,
  type StartResult,
  type WorkflowRunStore,
} from "./runner";

/** A card, and where it lives on its surface. */
export interface CardRef {
  /** The card's stable id (a GitHub issue's node id). */
  readonly card: string;
  readonly board?: string;
  readonly surface?: Readonly<Record<string, string | number>>;
  /** The card's labels, one of which may pick its workflow. */
  readonly labels?: ReadonlyArray<string>;
}

/** What Kado does on a card's surface. Each call must be safe to repeat. */
export interface CardSurface {
  /** Post once per marker: look for it first, so a retry finds what's there. */
  comment(card: CardRef, marker: string, body: string): Promise<void>;
  /** Put the card in a column of its board; already there is fine. */
  moveTo(card: CardRef, column: string): Promise<void>;
  /** Open the pull request for a code result, once per marker. */
  openPullRequest(record: WorkflowRunRecord, marker: string): Promise<void>;
}

/** A card's place on a board: the board, its settings and the card's column. */
export interface WorkflowPlace {
  readonly board?: string;
  readonly settings?: BoardSettings;
  readonly column?: string;
}

/** The organization's registry and roles for a card, when it has any. */
export type OrgSource = (card: {
  readonly surface?: Readonly<Record<string, string | number>>;
}) => Promise<OrgWorkflows | undefined>;

export interface CardLocks {
  acquireLock(
    name: string,
    ttlMs: number,
    waitMs?: number,
  ): Promise<string | undefined>;
  releaseLock(name: string, owner: string): Promise<void>;
}

export type ReviewDecision =
  | { readonly outcome: "none" }
  | { readonly outcome: "unknown"; readonly outcomes: string[] }
  | {
      readonly outcome: "unauthorized";
      readonly role: string;
      readonly people: string[];
    }
  | { readonly outcome: "stale" }
  | { readonly outcome: "decided"; readonly record: WorkflowRunRecord };

/**
 * A decision said in words: one of the pending step's edge labels, then
 * optionally a colon and what to change. Trailing prose without a colon
 * (such as "yes but please wait") is rejected. The longest label wins.
 */
export const parseOutcome = (
  text: string,
  labels: ReadonlyArray<string>,
): { outcome: string; feedback?: string } | undefined => {
  const said = text.trim();
  for (const label of [...labels].sort((x, y) => y.length - x.length)) {
    if (said.toLowerCase().startsWith(label.toLowerCase())) {
      const rest = said.slice(label.length);
      if (/^[.!]*$/.test(rest)) {
        return { outcome: label };
      }
      const withColon = /^\s*:\s*([\s\S]*)$/.exec(rest);
      if (withColon) {
        const feedback = withColon[1].trim();
        return { outcome: label, ...(feedback ? { feedback } : {}) };
      }
    }
  }
  return undefined;
};

const LOCK_MS = 60_000;

/** GitHub refuses a comment over 65,536 characters; leave room for the rest of it. */
const COMMENT_ROOM = 60_000;

/**
 * Each artifact's text for a comment, cut so all of them together fit in
 * `room` characters. A cut one says so and links the full text when it has a
 * url, else says the run record keeps it.
 */
export const artifactTexts = (
  record: Pick<WorkflowRunRecord, "artifacts">,
  room: number,
): string[] => {
  const share = Math.max(
    500,
    Math.floor(room / Math.max(1, record.artifacts.length)),
  );
  return record.artifacts.map((a) => {
    const text = a.content ?? a.url ?? "";
    if (text.length <= share) return text;
    const note = `\n\n…(cut to fit a GitHub comment; ${a.url ? `full text: ${a.url}` : "the full text is kept on the run record"})`;
    return clip(text, share, note);
  });
};

/**
 * Cards run their workflows through the real intake and approval paths:
 * assignment starts a run, a person's decision resumes it, and every step is
 * safe to repeat. One card's steps run one at a time under a lock, so two
 * deliveries of the same event can't both act on the same record.
 */
export class WorkflowCards {
  public readonly runner: WorkflowRunner;

  public constructor(
    providers: Readonly<Record<string, WorkflowProvider>>,
    private readonly store: WorkflowRunStore,
    private readonly surface: CardSurface,
    private readonly locks: CardLocks,
    private readonly org: OrgSource = async () => undefined,
    now: () => string = () => new Date().toISOString(),
    private readonly log: (line: Record<string, unknown>) => void = () => {},
    private readonly flags: (
      card: CardRef,
    ) => Promise<DeliveryFlags> = async () => ({}),
  ) {
    this.runner = new WorkflowRunner(providers, store, this.effects(), now);
  }

  /**
   * An asked-for card: start the workflow it resolves to, at the step its
   * column stands for. False when that is Kado's own engine (the built-in
   * software delivery), and the card is a coding card as before.
   */
  public async intake(
    card: CardRef,
    places: ReadonlyArray<WorkflowPlace>,
  ): Promise<boolean> {
    for (const place of places.length ? places : [{}]) {
      const result = await this.exclusive(card.card, () =>
        this.begin(card, place),
      );
      if (result) return true;
    }
    return false;
  }

  /**
   * A card moved into a column. A card that already has runs, none going,
   * and enters a column that stands for a step goes on from that step;
   * others are left alone, since moving a card is not asking for work, and
   * Kado's own moves, which show where a run is, start nothing.
   */
  public async onColumn(card: CardRef, place: WorkflowPlace): Promise<boolean> {
    return this.exclusive(card.card, async () => {
      const runs = await this.store.list(card.card);
      if (runs.length === 0) return false;
      if (runs.some((r) => r.status === "running" || awaitingReview(r))) {
        return false;
      }
      const resolved = resolveWorkflow({
        org: await this.org(card),
        labels: card.labels,
        board: place.settings,
        flags: await this.flags(card),
        column: place.column,
      });
      if ("refused" in resolved || !place.column) return false;
      const step = resolved.byColumn[place.column.toLowerCase()];
      const target = stepOf(resolved.workflow, step);
      if (!target || target.kind === "milestone") return false;
      // The column Kado itself moved the card to.
      if (runs.some((r) => r.step === step)) return false;
      return this.begin(card, place);
    });
  }

  /** The outcomes a card's waiting decision offers; after its last run ended, the labels it had. */
  public async pendingOutcomes(card: string): Promise<string[]> {
    const awaiting = await this.awaiting(card);
    if (awaiting) return outcomesOf(awaiting.workflow, awaiting.step);
    // Nothing waits, but a decision said again after the run ended is still a
    // decision, answered with "nothing is waiting", not a request for new work.
    const last = (await this.store.list(card))
      .filter((r) => isRunFinal(r.status))
      .pop();
    return last
      ? last.workflow.steps.flatMap((s) =>
          s.kind === "decision" ? outcomesOf(last.workflow, s.id) : [],
        )
      : [];
  }

  /**
   * A person's decision on the card's run waiting at a decision step. The
   * outcome is the label of one of that step's edges. `member` says the
   * surface already checked they belong; the step's role narrows that to the
   * people the organization gave the role, when it named any. A decision
   * made before the review was asked for (`at`) is stale, and one with
   * nothing awaiting it does nothing, so a repeated event changes nothing.
   */
  public async decide(args: {
    card: string;
    by: string;
    member: boolean;
    outcome: string;
    feedback?: string;
    /** When the person said it. */
    at?: string;
  }): Promise<ReviewDecision> {
    return this.exclusive(args.card, async () => {
      const awaiting = await this.awaiting(args.card);
      const step = awaiting && pendingDecision(awaiting);
      if (!awaiting || !step) return { outcome: "none" };
      const outcomes = outcomesOf(awaiting.workflow, step.id);
      if (
        !outcomes.some((o) => o.toLowerCase() === args.outcome.toLowerCase())
      ) {
        return { outcome: "unknown", outcomes };
      }
      const role = step.role ?? "";
      const people = roleHolders(awaiting.workflow, role);
      const allowed = people.length
        ? people.some((p) => p.toLowerCase() === args.by.toLowerCase())
        : args.member;
      if (!allowed) {
        return { outcome: "unauthorized", role, people: [...people] };
      }
      if (
        args.at &&
        awaiting.reviewRequestedAt &&
        Date.parse(args.at) < Date.parse(awaiting.reviewRequestedAt)
      ) {
        return { outcome: "stale" };
      }
      const record = await this.runner.decide(
        awaiting.key,
        args.outcome,
        args.feedback,
        args.by,
      );
      return { outcome: "decided", record };
    });
  }

  /** Stop a card's runs that are still going. */
  public async cancel(card: string): Promise<number> {
    return this.exclusive(card, async () => {
      let canceled = 0;
      for (const run of await this.store.list(card)) {
        if (run.status === "running" || run.status === "waiting_for_approval") {
          await this.runner.cancel(run.key);
          canceled++;
        }
      }
      return canceled;
    });
  }

  /** A card's runs, for where it lives. */
  public runsOf(card: string): Promise<Array<WorkflowRunRecord>> {
    return this.store.list(card);
  }

  /** Whether a card has any workflow run. */
  public async hasRuns(card: string): Promise<boolean> {
    return (await this.store.list(card)).length > 0;
  }

  /**
   * The scheduled backstop, and a restart's first act: look again at runs
   * still going or with effects left, and finish them. A failing run doesn't
   * stop the others.
   */
  public async sweep(): Promise<number> {
    let swept = 0;
    for (const run of await this.store.open()) {
      try {
        await this.exclusive(run.card, () => this.runner.sync(run.key));
        swept++;
      } catch (error) {
        this.log({
          msg: "kado.workflow_sweep_failed",
          run: run.key,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return swept;
  }

  private async awaiting(card: string) {
    return (await this.store.list(card)).filter(awaitingReview).pop();
  }

  private async begin(card: CardRef, place: WorkflowPlace): Promise<boolean> {
    const resolved = resolveWorkflow({
      org: await this.org(card),
      labels: card.labels,
      board: place.settings,
      flags: await this.flags(card),
      column: place.column,
    });
    if ("refused" in resolved) {
      this.log({
        msg: "kado.workflow_refused",
        card: card.card,
        reason: resolved.refused,
      });
      await this.surface.comment(
        card,
        `refused:${resolved.refused}`,
        `I can't run the workflow for this card: ${resolved.refused}.`,
      );
      return true;
    }
    // A run already going for the card carries on; a card Kado moved to show
    // a later step must not start a second one at that step.
    const going = (await this.store.list(card.card)).find(
      (r) => !isRunFinal(r.status),
    );
    if (going) {
      await this.runner.sync(going.key);
      return true;
    }
    const started: StartResult = await this.runner.start({
      card: card.card,
      workflow: resolved.workflow,
      step: resolved.step,
      columns: resolved.columns,
      ...(place.board ? { board: place.board } : {}),
      ...(card.surface ? { surface: card.surface } : {}),
    });
    if ("coding" in started) return false;
    if ("refused" in started) {
      this.log({
        msg: "kado.workflow_refused",
        card: card.card,
        reason: started.refused,
      });
      await this.surface.comment(
        card,
        `refused:${started.refused}`,
        `I can't run the workflow ${resolved.workflow.name}@${resolved.workflow.version} here: ${started.refused}.`,
      );
    }
    return true;
  }

  private async exclusive<T>(card: string, work: () => Promise<T>): Promise<T> {
    const name = `workflow:${card}`;
    const owner = await this.locks.acquireLock(name, LOCK_MS, LOCK_MS / 2);
    // The caller's delivery is retried, so a busy card isn't skipped.
    if (!owner) throw new Error(`workflow card ${card} is busy`);
    try {
      return await work();
    } finally {
      await this.locks.releaseLock(name, owner);
    }
  }

  private effects(): RunEffects {
    const marker = (record: WorkflowRunRecord, key: string) =>
      `${record.key}#${key}`;
    /** "Account owner" and, when the organization named them, @mentions. */
    const swimlane = async (record: WorkflowRunRecord, role?: string) => {
      if (!role) return { name: "", mention: "" };
      const people = roleHolders(record.workflow, role);
      return {
        name: roleName(record.workflow, role),
        mention: people.map((p) => `@${p}`).join(" "),
      };
    };
    const provider = (record: WorkflowRunRecord) =>
      record.workflow.engine.kind === "provider"
        ? record.workflow.engine.provider
        : "kado";
    return {
      projectStep: async (record, key) => {
        const step = stepOf(record.workflow, record.step);
        if (!step) return;
        const who = await swimlane(record, step.role);
        await this.surface.comment(
          record,
          marker(record, key),
          `Now at: **${step.title}** (${step.kind}${who.name ? ` · ${who.name}` : ""}), ${record.workflow.name}@${record.workflow.version}.`,
        );
        const column = record.columns[step.id];
        if (column) await this.surface.moveTo(record, column);
      },
      requestReview: async (record, key) => {
        const step = pendingDecision(record);
        if (!step) return;
        const who = await swimlane(record, step.role);
        const options = outcomesOf(record.workflow, step.id)
          .map((o) => `\`@kado ${o}\``)
          .join(", ");
        await this.surface.comment(
          record,
          marker(record, key),
          [
            `${who.mention ? `${who.mention} ` : ""}Awaiting ${step.title}${who.name ? ` · ${who.name}` : ""}`,
            `Reply with ${options}; add \`: <what to change>\` to say why.`,
            // A run waiting at a decision hasn't finished, so this is the
            // only place its draft appears.
            ...artifactTexts(record, COMMENT_ROOM - 1_000),
          ].join("\n\n"),
        );
      },
      publishArtifact: (record, key) =>
        this.surface.comment(
          record,
          marker(record, key),
          artifactTexts(record, COMMENT_ROOM - record.artifacts.length * 300)
            .map((text, i) =>
              [
                `**${record.artifacts[i].title || record.artifacts[i].kind}** (${record.artifacts[i].kind}, ${record.workflow.name}@${record.version}, ${provider(record)})`,
                text,
              ].join("\n\n"),
            )
            .join("\n\n---\n\n"),
        ),
      openPullRequest: (record, key) =>
        this.surface.openPullRequest(record, marker(record, key)),
      reportEnding: (record, key, problem) =>
        this.surface.comment(
          record,
          marker(record, key),
          problem
            ? `The workflow finished but ${problem}.`
            : `The workflow ${record.status === "canceled" ? "was canceled" : "failed"}.`,
        ),
    };
  }
}
