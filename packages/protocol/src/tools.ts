import { z } from "zod";

/**
 * A tool (or a connector's tool) as a registry holds it: a unique name, an
 * optional config schema, and whatever else the tool carries. The registry
 * owns the name and the configuration; the rest belongs to the caller.
 */
export type ToolConfigSchema<Config = unknown> = z.ZodType<Config>;

export interface ToolEntry<Config = unknown> {
  /** The name tools register under, and configurations are keyed by. */
  readonly name: string;
  /** What the tool does, for listings. */
  readonly description?: string;
  /** Validates the tool's configuration whenever it is set. */
  readonly configSchema?: ToolConfigSchema<Config>;
  /** The rest of the tool: its handler, its connector, and so on. */
  readonly [key: string]: unknown;
}

/** Tool names: lowercase, starting with a letter, so each name is canonical. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9._-]*$/;

/** The name is already taken, or the registration is malformed. */
export class ToolRegistryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ToolRegistryError";
  }
}

/** A tool's configuration did not satisfy its declared schema. */
export class ToolConfigError extends ToolRegistryError {
  public constructor(
    public readonly tool: string,
    message: string,
    public readonly issues?: z.ZodError,
  ) {
    super(message);
    this.name = "ToolConfigError";
  }
}

const copy = <T>(name: string, value: T): T => {
  try {
    return structuredClone(value);
  } catch {
    throw new ToolConfigError(
      name,
      `configuration for tool ${name} is not plain data and cannot be stored`,
    );
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (name: string, error: z.ZodError): ToolConfigError => {
  const detail = z.prettifyError(error);
  return new ToolConfigError(
    name,
    `invalid configuration for tool ${name}: ${detail}`,
    error,
  );
};

/**
 * Tools and connectors by unique name, with their configuration kept apart.
 *
 * Registration is explicit: a name can be used once, and unregistering it
 * forgets both the tool and its configuration. A tool's config schema is
 * checked every time its configuration is set, so a bad config never
 * replaces a good one.
 */
export class ToolRegistry<Entry extends ToolEntry = ToolEntry> {
  private readonly byName = new Map<string, Entry>();
  private readonly configs = new Map<string, unknown>();

  public constructor(entries: Iterable<Entry> = []) {
    for (const entry of entries) this.register(entry);
  }

  /**
   * Registers a tool under its name. A second tool with that name is
   * rejected, so one tool can never silently replace another.
   */
  public register(entry: Entry): void;
  public register(name: string, definition?: Omit<Entry, "name">): void;
  public register(
    entryOrName: Entry | string,
    definition?: Omit<Entry, "name">,
  ): void {
    const entry =
      typeof entryOrName === "string"
        ? ({ ...definition, name: entryOrName } as Entry)
        : entryOrName;
    const name: unknown = entry?.name;
    if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
      throw new ToolRegistryError(
        `a tool needs a name matching ${TOOL_NAME_PATTERN} to be registered`,
      );
    }
    if (this.byName.has(name)) {
      throw new ToolRegistryError(`tool ${name} is already registered`);
    }
    // Held as a frozen copy, so the caller can't change it after the fact.
    this.byName.set(name, Object.freeze({ ...entry }));
  }

  /** The tool registered under this name, if any. */
  public get(name: string): Entry | undefined {
    return this.byName.get(name);
  }

  /** The tool registered under this name; throws when there isn't one. */
  public require(name: string): Entry {
    const tool = this.byName.get(name);
    if (!tool) throw new ToolRegistryError(`no tool is registered as ${name}`);
    return tool;
  }

  /** Whether a tool is registered under this name. */
  public has(name: string): boolean {
    return this.byName.has(name);
  }

  /** Every registered tool, in registration order. */
  public list(): Array<Entry> {
    return [...this.byName.values()];
  }

  /** Every registered name, in registration order. */
  public names(): Array<string> {
    return [...this.byName.keys()];
  }

  /**
   * Removes a tool and its configuration. Returns whether it was there.
   */
  public unregister(name: string): boolean {
    this.configs.delete(name);
    return this.byName.delete(name);
  }

  /**
   * Sets a tool's configuration, validated against the schema it declared.
   * A tool that declared no schema accepts no configuration. An invalid
   * configuration throws a `ToolConfigError` and leaves the previous one
   * untouched. Secrets belong in a secret reference, never as a raw value.
   */
  public setConfig<Config = unknown>(name: string, config: Config): void {
    const tool = this.require(name);
    const schema = tool.configSchema;
    if (!schema) {
      throw new ToolConfigError(
        name,
        `tool ${name} declares no config schema, so it takes no configuration`,
      );
    }
    const parsed = schema.safeParse(config);
    if (!parsed.success) throw invalid(name, parsed.error);
    this.configs.set(name, copy(name, parsed.data));
  }

  /**
   * A tool's configuration, or undefined when it has none. Each tool has
   * its own entry; reading one never reads another's.
   */
  public getConfig<Config = unknown>(name: string): Config | undefined {
    if (!this.byName.has(name)) return undefined;
    return copy(name, this.configs.get(name) as Config | undefined);
  }

  /**
   * Updates a tool's configuration. Object configs merge over the current
   * one; anything else replaces it. The result is validated as a whole.
   */
  public updateConfig<Config = unknown>(name: string, patch: Config): void {
    const current = this.getConfig<unknown>(name);
    const next =
      isRecord(current) && isRecord(patch) ? { ...current, ...patch } : patch;
    this.setConfig(name, next);
  }

  /** Forgets a tool's configuration but keeps the tool registered. */
  public clearConfig(name: string): boolean {
    this.require(name);
    return this.configs.delete(name);
  }
}
