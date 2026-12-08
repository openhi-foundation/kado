import type { AddNoteRequest, NoteRole, OrgNote } from "@kado/protocol";
import { CoordinatorError } from "./errors";
import type {
  Compaction,
  MemberCheck,
  MemoryView,
  Proposal,
  Published,
} from "./memory";
import type { StatementResources } from "./ohir";

/** The provider every organization uses until it picks another. */
export const DEFAULT_MEMORY_PROVIDER = "dynamodb";

/**
 * What a provider can do. A provider that can't do one of these throws
 * `MemoryUnsupported` from its operations, never silently ignores them.
 *
 * - `retrieve`: list, get, statements, view, render, lookup.
 * - `write`: add, propose, publish, addTesting, accept, reject, learn, and the digest
 *   writes (compactions, putDigest, revertDigest).
 * - `delete`: remove, unlearn, forget.
 */
export interface MemoryCapabilities {
  readonly retrieve: boolean;
  readonly write: boolean;
  readonly delete: boolean;
}

/** A note a run read, and which version of it, so the run can be traced. */
export interface MemorySource {
  /** The provider's id for it, such as a ContextNest node id. */
  readonly id: string;
  readonly version?: number | string;
  readonly checksum?: string;
  /** Only the start of it fit the prompt bound. */
  readonly truncated?: boolean;
}

/** The notes a run reads, and where each came from. */
export interface RenderedMemory {
  readonly text: string;
  readonly sources: ReadonlyArray<MemorySource>;
}

/** A learned fact: a person helping, a reviewer, a check that flaked. */
export interface LearnedFact {
  readonly kind: "person" | "flaky";
  readonly repository: string;
  readonly subject: string;
  readonly role?: NoteRole;
}

/**
 * Where organization knowledge lives: notes, proposals and digests. Coordinator
 * tasks, leases and budgets are not here and never go through a provider.
 *
 * Rules every provider keeps:
 * - Scoped by `owner` (the organization, or a Kado org's id) and, for notes
 *   about a repository, by `repository`. One owner's notes never come back for
 *   another, whatever the provider.
 * - Writes with a `ref` (`propose`, `addTesting`, `learn`) happen once per
 *   `ref`; repeating one is a no-op that returns false.
 * - `render` stays within `MEMORY_BYTES` of notes and `DIGEST_CHARS` of digest.
 * - People who are no longer members are left out of `view`, `render` and
 *   `lookup` when a `MemberCheck` says so.
 * - Failures are thrown, never swallowed or answered from another provider.
 */
export interface OrgMemoryProvider {
  list(owner: string): Promise<Array<OrgNote>>;
  get(owner: string, id: string): Promise<OrgNote | undefined>;
  /**
   * The goals, constraints, decisions and owners as OHIR resources (Goal,
   * Basic, with Provenance, Person, Group and
   * Organization), for one repository and the whole organization, or all.
   */
  statements(
    owner: string,
    repository?: string,
  ): Promise<Array<StatementResources>>;
  add(owner: string, input: AddNoteRequest): Promise<OrgNote>;
  propose(
    owner: string,
    repository: string | undefined,
    proposal: Proposal,
    ref: string,
  ): Promise<boolean>;
  /**
   * A goal, constraint, decision or owner the Lead or PM publishes as Kado's
   * own, active at once, with its run. Once per `ref`.
   */
  publish(
    owner: string,
    repository: string | undefined,
    note: Published,
    ref: string,
  ): Promise<boolean>;
  addTesting(
    owner: string,
    learned: {
      readonly subject: string;
      readonly text: string;
      readonly repository?: string;
    },
    ref: string,
  ): Promise<boolean>;
  accept(owner: string, id: string): Promise<OrgNote>;
  reject(owner: string, id: string): Promise<void>;
  remove(owner: string, id: string): Promise<void>;
  learn(
    owner: string,
    fact: LearnedFact & { readonly ref: string; readonly link?: string },
  ): Promise<boolean>;
  unlearn(owner: string, fact: LearnedFact): Promise<void>;
  forget(owner: string, login: string): Promise<number>;
  view(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<MemoryView>;
  render(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<string>;
  lookup(
    owner: string,
    filter: { readonly repository?: string; readonly subject?: string },
    isMember?: MemberCheck,
  ): Promise<Array<{ id: string; line: string; repository?: string }>>;
  /**
   * `render` with what it read, for providers whose notes live elsewhere and
   * change under their own versions. The run records the sources.
   */
  renderSourced?(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<RenderedMemory>;
  compactions(): Promise<Array<Compaction>>;
  putDigest(
    owner: string,
    repository: string,
    text: string,
    coveredUntil: string,
  ): Promise<OrgNote>;
  revertDigest(owner: string, repository: string): Promise<OrgNote | undefined>;
}

const RETRIEVE = [
  "list",
  "get",
  "statements",
  "view",
  "render",
  "renderSourced",
  "lookup",
] as const satisfies ReadonlyArray<keyof OrgMemoryProvider>;
const DELETE = ["remove", "unlearn", "forget"] as const satisfies ReadonlyArray<
  keyof OrgMemoryProvider
>;
const WRITE = [
  "add",
  "propose",
  "publish",
  "addTesting",
  "accept",
  "reject",
  "learn",
  "compactions",
  "putDigest",
  "revertDigest",
] as const satisfies ReadonlyArray<keyof OrgMemoryProvider>;

/** Which capability gates each operation. */
export const OPERATION_CAPABILITY: Record<
  keyof OrgMemoryProvider,
  keyof MemoryCapabilities
> = {
  ...Object.fromEntries(RETRIEVE.map((o) => [o, "retrieve"])),
  ...Object.fromEntries(DELETE.map((o) => [o, "delete"])),
  ...Object.fromEntries(WRITE.map((o) => [o, "write"])),
} as Record<keyof OrgMemoryProvider, keyof MemoryCapabilities>;

/** A provider was asked for something it doesn't do (HTTP 501). */
export class MemoryUnsupported extends CoordinatorError {
  public constructor(provider: string, operation: string) {
    super(
      "unsupported",
      `the ${provider} memory provider doesn't support ${operation}`,
    );
  }
}

/**
 * Run a write a background path makes on its own (learning, proposing,
 * forgetting). An organization whose provider doesn't write skips it and
 * gets `fallback`; any other failure still throws.
 */
export const unlessUnsupported = async <T>(
  run: () => Promise<T>,
  fallback: T,
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MemoryUnsupported) return fallback;
    throw error;
  }
};

/** The organization's provider isn't there or isn't answering (HTTP 503). */
export class MemoryUnavailable extends CoordinatorError {
  public constructor(provider: string, reason: string) {
    super(
      "unavailable",
      `the ${provider} memory provider is unavailable: ${reason}`,
    );
  }
}

export interface MemoryProviderRegistration {
  readonly name: string;
  readonly capabilities: MemoryCapabilities;
  readonly provider: OrgMemoryProvider;
}

/**
 * Wraps a provider so operations outside its capabilities throw
 * `MemoryUnsupported`. For read-only providers, and for an operator who
 * wants an organization's memory frozen.
 */
export const withCapabilities = (
  name: string,
  provider: OrgMemoryProvider,
  capabilities: MemoryCapabilities,
): OrgMemoryProvider =>
  new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      const need = OPERATION_CAPABILITY[prop as keyof OrgMemoryProvider];
      if (typeof value !== "function" || !need) return value;
      if (!capabilities[need]) {
        return async () => {
          throw new MemoryUnsupported(name, String(prop));
        };
      }
      return value.bind(target);
    },
  });

/**
 * The provider an organization picked, or an error saying it isn't there.
 * It never answers from a different provider: an org on an unavailable
 * provider fails visibly rather than reading, or writing, someone else's.
 */
export class MemoryProviders {
  private readonly byName = new Map<string, OrgMemoryProvider>();

  public constructor(
    registrations: ReadonlyArray<MemoryProviderRegistration>,
    /** The provider name an owner chose; unset means the default. */
    private readonly choice: (
      owner: string,
    ) => Promise<string | undefined> = async () => undefined,
  ) {
    for (const r of registrations) {
      this.byName.set(
        r.name,
        withCapabilities(r.name, r.provider, r.capabilities),
      );
    }
  }

  public names(): Array<string> {
    return [...this.byName.keys()];
  }

  /** The name of the provider an owner uses. */
  public async choiceOf(owner: string): Promise<string> {
    return (await this.choice(owner)) ?? DEFAULT_MEMORY_PROVIDER;
  }

  public named(name: string): OrgMemoryProvider {
    const found = this.byName.get(name);
    if (!found) throw new MemoryUnavailable(name, "it isn't configured here");
    return found;
  }

  public async providerOf(owner: string): Promise<OrgMemoryProvider> {
    const name = await this.choiceOf(owner);
    const found = this.byName.get(name);
    if (!found) throw new MemoryUnavailable(name, "it isn't configured here");
    return found;
  }
}

/**
 * The provider the rest of Kado talks to: each call goes to the owner's
 * provider. Errors from a provider pass through; a plain failure (not
 * already a coordinator error) is reported as unavailable.
 */
export class RoutedOrgMemory implements OrgMemoryProvider {
  public constructor(private readonly providers: MemoryProviders) {}

  private async call<T>(
    owner: string,
    run: (p: OrgMemoryProvider) => Promise<T>,
  ): Promise<T> {
    const provider = await this.providers.providerOf(owner);
    try {
      return await run(provider);
    } catch (error) {
      if (error instanceof CoordinatorError) throw error;
      throw new MemoryUnavailable(
        (await this.nameOf(owner)) ?? DEFAULT_MEMORY_PROVIDER,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async nameOf(owner: string): Promise<string | undefined> {
    try {
      return await this.providers.choiceOf(owner);
    } catch {
      return undefined;
    }
  }

  public list(owner: string) {
    return this.call(owner, (p) => p.list(owner));
  }
  public get(owner: string, id: string) {
    return this.call(owner, (p) => p.get(owner, id));
  }
  public statements(owner: string, repository?: string) {
    return this.call(owner, (p) => p.statements(owner, repository));
  }
  public add(owner: string, input: AddNoteRequest) {
    return this.call(owner, (p) => p.add(owner, input));
  }
  public propose(
    owner: string,
    repository: string,
    proposal: Proposal,
    ref: string,
  ) {
    return this.call(owner, (p) => p.propose(owner, repository, proposal, ref));
  }
  public publish(
    owner: string,
    repository: string,
    note: Published,
    ref: string,
  ) {
    return this.call(owner, (p) => p.publish(owner, repository, note, ref));
  }
  public addTesting(
    owner: string,
    learned: Parameters<OrgMemoryProvider["addTesting"]>[1],
    ref: string,
  ) {
    return this.call(owner, (p) => p.addTesting(owner, learned, ref));
  }
  public accept(owner: string, id: string) {
    return this.call(owner, (p) => p.accept(owner, id));
  }
  public reject(owner: string, id: string) {
    return this.call(owner, (p) => p.reject(owner, id));
  }
  public remove(owner: string, id: string) {
    return this.call(owner, (p) => p.remove(owner, id));
  }
  public learn(owner: string, fact: Parameters<OrgMemoryProvider["learn"]>[1]) {
    return this.call(owner, (p) => p.learn(owner, fact));
  }
  public unlearn(owner: string, fact: LearnedFact) {
    return this.call(owner, (p) => p.unlearn(owner, fact));
  }
  /**
   * Someone left: forget them in every provider that keeps Kado's notes,
   * not only the one the organization reads now, so switching back to one
   * never brings back notes about a person who has gone. A read-only
   * provider (a nest has its own forget) is skipped; the count is the total.
   */
  public async forget(owner: string, login: string): Promise<number> {
    let removed = 0;
    let kept = false;
    for (const name of this.providers.names()) {
      const forgot = await unlessUnsupported(
        () => this.providers.named(name).forget(owner, login),
        undefined,
      );
      if (forgot === undefined) continue;
      kept = true;
      removed += forgot;
    }
    if (!kept) {
      throw new MemoryUnsupported(
        (await this.nameOf(owner)) ?? DEFAULT_MEMORY_PROVIDER,
        "forget",
      );
    }
    return removed;
  }
  public view(owner: string, repository: string, isMember?: MemberCheck) {
    return this.call(owner, (p) => p.view(owner, repository, isMember));
  }
  public render(owner: string, repository: string, isMember?: MemberCheck) {
    return this.call(owner, (p) => p.render(owner, repository, isMember));
  }
  public async renderSourced(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<RenderedMemory> {
    return this.call(owner, async (p) =>
      p.renderSourced
        ? p.renderSourced(owner, repository, isMember)
        : { text: await p.render(owner, repository, isMember), sources: [] },
    );
  }
  public lookup(
    owner: string,
    filter: { readonly repository?: string; readonly subject?: string },
    isMember?: MemberCheck,
  ) {
    return this.call(owner, (p) => p.lookup(owner, filter, isMember));
  }
  public putDigest(
    owner: string,
    repository: string,
    text: string,
    coveredUntil: string,
  ) {
    return this.call(owner, (p) =>
      p.putDigest(owner, repository, text, coveredUntil),
    );
  }
  public revertDigest(owner: string, repository: string) {
    return this.call(owner, (p) => p.revertDigest(owner, repository));
  }

  /**
   * Compactions across every provider that can write. Each provider's
   * answer keeps only the owners that chose it, so one provider never
   * compacts, or digests, another's tenants. A provider without writes is
   * skipped; one that fails is rethrown after the others were collected.
   */
  public async compactions(): Promise<Array<Compaction>> {
    const out: Array<Compaction> = [];
    const errors: Array<unknown> = [];
    for (const name of this.providers.names()) {
      try {
        for (const c of await this.providers.named(name).compactions()) {
          if ((await this.providers.choiceOf(c.owner)) === name) out.push(c);
        }
      } catch (error) {
        if (!(error instanceof MemoryUnsupported)) errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
    return out;
  }
}

/**
 * Memory for a deployment: the DynamoDB provider as the default, any extra
 * providers, and each organization's choice from its `memoryProvider`
 * setting, which is `dynamodb` until it says otherwise, so existing installs
 * keep their notes with no migration.
 */
export const routedMemory = (
  dynamodb: OrgMemoryProvider,
  choice: (owner: string) => Promise<string | undefined>,
  extra: ReadonlyArray<MemoryProviderRegistration> = [],
): RoutedOrgMemory =>
  new RoutedOrgMemory(
    new MemoryProviders(
      [
        {
          name: DEFAULT_MEMORY_PROVIDER,
          capabilities: { retrieve: true, write: true, delete: true },
          provider: dynamodb,
        },
        ...extra,
      ],
      choice,
    ),
  );
