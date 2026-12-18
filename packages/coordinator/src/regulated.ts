import type { OrgNote } from "@kado/protocol";
import type { ChatModel } from "./assistant/model";
import { CoordinatorError } from "./errors";
import type { MemoryCapabilities, OrgMemoryProvider } from "./memory-provider";
import type { ModelKeys } from "./models/providers";

/*
 * Extension points for deployments that handle protected data. Kado knows
 * nothing of any industry here: a product supplies the policies, and Kado
 * calls them at the points where data is read, written, sent out or kept.
 */

// -- Models ----------------------------------------------------------------

/** Model providers Kado serves itself; a product's can't take these names. */
export const BUILT_IN_MODEL_PROVIDERS: ReadonlyArray<string> = Object.freeze([
  "bedrock",
  "anthropic",
  "openai",
]);

/** A model provider a product adds, such as a model hosted inside its network. */
export interface ModelProviderRegistration {
  readonly name: string;
  /** Whether prompts sent to it may carry protected data. Declared, default false. */
  readonly protectedData?: boolean;
  create(deps: {
    readonly model: string;
    readonly baseUrl?: string;
    readonly keys: ModelKeys;
  }): ChatModel;
}

/**
 * The model providers of one installation: the product's, by name. An
 * installation chooses by name, so two installations of one product can use
 * different providers. A name that isn't registered fails visibly; it never
 * falls back to another provider.
 */
export class ModelProviderRegistry {
  private readonly byName = new Map<string, ModelProviderRegistration>();

  public constructor(registrations: ReadonlyArray<ModelProviderRegistration>) {
    for (const r of registrations) {
      if (BUILT_IN_MODEL_PROVIDERS.includes(r.name.toLowerCase())) {
        throw new CoordinatorError(
          "bad_request",
          `model provider ${r.name} would replace a Kado one; give it another name`,
        );
      }
      if (this.byName.has(r.name)) {
        throw new CoordinatorError(
          "bad_request",
          `two model providers are named ${r.name}`,
        );
      }
      this.byName.set(r.name, r);
    }
  }

  public has(name: string): boolean {
    return this.byName.has(name);
  }

  public names(): Array<string> {
    return [...this.byName.keys()];
  }

  /**
   * The model for a provider the product registered. `protectedData` is
   * required so a caller must decide: when true, a provider that doesn't
   * declare it may hold protected data is refused.
   */
  public create(
    name: string,
    model: string,
    keys: ModelKeys,
    options: {
      readonly baseUrl?: string;
      readonly protectedData: boolean;
    },
  ): ChatModel {
    const found = this.byName.get(name);
    if (!found) {
      throw new CoordinatorError(
        "unavailable",
        `the ${name} model provider isn't configured here`,
      );
    }
    if (options.protectedData && !found.protectedData) {
      throw new CoordinatorError(
        "forbidden",
        `the ${name} model provider isn't declared for protected data`,
      );
    }
    return found.create({ model, baseUrl: options.baseUrl, keys });
  }
}

// -- Audit -----------------------------------------------------------------

/** One access to data a deployment may need to account for. */
export interface AuditEvent {
  readonly at: string;
  readonly action: "read" | "write" | "delete" | "access";
  /**
   * `allowed` for an operation that was permitted to run; `refused` for an
   * attempt that was turned away before it reached the store (`access`).
   */
  readonly outcome: "allowed" | "refused";
  /** The store: a memory provider's name, for example. */
  readonly store: string;
  /** The organization whose data it is; `*` for an operation across all. */
  readonly owner: string;
  /** The operation, such as `render` or `forget`. */
  readonly operation: string;
  /** The person or record it concerns, when the call names one. */
  readonly subject?: string;
  /** Whether the store is declared fit to hold protected data. */
  readonly protectedData: boolean;
}

/**
 * Called before each read, write and delete that the store's capabilities
 * allow (an operation it doesn't support is never audited as an access), and
 * for each attempt refused because a store isn't declared for protected data.
 * When it throws, the operation does not run: a deployment that must account
 * for every access can't have accesses it failed to record.
 */
export type AuditHook = (event: AuditEvent) => void | Promise<void>;

const ACTION_OF: Record<keyof MemoryCapabilities, AuditEvent["action"]> = {
  retrieve: "read",
  write: "write",
  delete: "delete",
};

/**
 * Wraps a memory provider so each operation is audited first. Put it inside
 * the capability gate so unsupported operations aren't recorded. `capabilityOf`
 * maps an operation to the capability that gates it.
 */
export const withAudit = (
  store: string,
  provider: OrgMemoryProvider,
  audit: AuditHook,
  capabilityOf: Record<string, keyof MemoryCapabilities>,
  protectedData: boolean,
  now: () => Date = () => new Date(),
): OrgMemoryProvider =>
  new Proxy(provider, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      const capability =
        typeof prop === "string" && Object.hasOwn(capabilityOf, prop)
          ? capabilityOf[prop]
          : undefined;
      if (typeof value !== "function" || !capability) return value;
      return async (...args: Array<unknown>) => {
        await audit({
          at: now().toISOString(),
          action: ACTION_OF[capability],
          outcome: "allowed",
          store,
          owner: typeof args[0] === "string" ? args[0] : "*",
          operation: String(prop),
          ...(typeof args[1] === "string" ? { subject: args[1] } : {}),
          protectedData,
        });
        const result: unknown = value.apply(target, args);

        return result;
      };
    },
  });

// -- Egress ----------------------------------------------------------------

/** Something about to leave Kado for a host. */
export interface EgressRequest {
  readonly owner: string;
  readonly host: string;
  /** What for, such as `model` or a connector's name. */
  readonly purpose: string;
  /** The payload may carry protected data. */
  readonly protectedData: boolean;
}

export type EgressVerdict =
  { readonly allow: true } | { readonly allow: false; readonly reason: string };

/** A product's rule for what may leave. Every rule must allow. */
export interface EgressControl {
  readonly name: string;
  check(request: EgressRequest): EgressVerdict | Promise<EgressVerdict>;
}

/** The first refusal, named for the control that gave it, or an allow. */
export const checkEgress = async (
  controls: ReadonlyArray<EgressControl>,
  request: EgressRequest,
): Promise<EgressVerdict> => {
  for (const control of controls) {
    const verdict = await control.check(request);
    if (!verdict.allow) {
      return { allow: false, reason: `${control.name}: ${verdict.reason}` };
    }
  }
  return { allow: true };
};

// -- Retention and forgetting ---------------------------------------------

/** Whom or what was forgotten, for a product to follow through on elsewhere. */
export interface ForgetEvent {
  readonly owner: string;
  readonly subject: string;
  readonly removed: number;
}

/** A product's retention rules. Both parts are optional. */
export interface RetentionHook {
  /** Whether a note has outlived its retention and should be removed. */
  expired?(owner: string, note: OrgNote): boolean | Promise<boolean>;
  /**
   * After a person is forgotten, so a product can forget them in its own
   * stores. The removal stands whether or not this throws: see
   * `ForgetFollowUpFailed`.
   */
  forgotten?(event: ForgetEvent): void | Promise<void>;
}
