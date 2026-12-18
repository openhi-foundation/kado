import type { AdminRoutes } from "../../router";
import { createDocumentClient } from "../../client";
import {
  ContextNest,
  contextNestRegistration,
  coordinatorNestDirectory,
  memoryProviderOf,
} from "../../contextnest";
import type { Coordinator } from "../../coordinator";
import type { InstallationInfo } from "../../installation-info";
import { McpTools } from "../../mcp-connector";
import { OrgMemory } from "../../memory";
import { routedMemory } from "../../memory-provider";
import type {
  MemoryProviderRegistration,
  OrgMemoryProvider,
} from "../../memory-provider";
import { DynamoNestLedger } from "../../nest-ledger";
import { DynamoOutboxStore, OpenHiOutbox, OpenHiSync } from "../../openhi-sync";
import { AwsSecretValues, SecretStore } from "../../secrets";
import { required } from "./environment";
import type { RuntimeStore } from "./store";
import { getNestKeys } from "./keys";

/**
 * What an installation adds to the public build: a hosted build installs it
 * once at start (src/lambda/hosted/). The public build installs none.
 */
export interface MemoryExtension {
  /** A memory provider that replaces the connected-nest one under its name. */
  readonly provider: (deps: {
    readonly coordinator: Coordinator;
    readonly nest?: ContextNest;
  }) => MemoryProviderRegistration;

  /** Admin routes for it. */
  readonly routes: (deps: {
    readonly coordinator: Coordinator;
  }) => (admin: AdminRoutes) => void;

  /** What `/v1/auth/config` says about this installation. */
  readonly installation?: InstallationInfo;
}

export class RuntimeMemory {
  constructor(private readonly store: RuntimeStore) {}

  private extension: MemoryExtension | undefined;
  public readonly installMemoryExtension = (
    installed: MemoryExtension,
  ): void => {
    this.extension = installed;
  };

  /** The extension's provider names and routes, for the router. */
  public readonly getMemoryExtension = () => {
    if (!this.extension) {
      return {};
    }

    const registration = this.extension.provider({
      coordinator: this.store.getCoordinator(),
      nest: this.getContextNest(),
    });

    const routes = this.extension.routes({
      coordinator: this.store.getCoordinator(),
    });

    const installation = this.extension.installation;

    return {
      builtInMemory: [registration.name],
      routes,
      ...(installation && { installation }),
    };
  };

  private memory: OrgMemoryProvider | undefined;

  /** The notes Kado keeps about each organization, in the same table. */
  public readonly getMemory = (): OrgMemoryProvider => {
    const nest = this.getContextNest();
    this.memory ??= routedMemory(
      new OrgMemory(
        createDocumentClient(),
        required("KADO_TABLE_NAME"),
        undefined,
        this.store.getCoordinator().kadoOrgs,
        async (kadoOrg, resources) =>
          this.getOpenHiSync()?.publish(kadoOrg, resources),
      ),
      async (owner) => memoryProviderOf(this.store.getCoordinator())(owner),
      this.extension
        ? [
            this.extension.provider({
              coordinator: this.store.getCoordinator(),
              nest,
            }),
          ]
        : nest
          ? [contextNestRegistration(nest)]
          : [],
    );

    return this.memory;
  };

  private contextNest: ContextNest | undefined;

  public readonly getContextNest = (): ContextNest | undefined => {
    const keys = getNestKeys();

    if (!keys) {
      return undefined;
    }

    this.contextNest ??= new ContextNest(
      coordinatorNestDirectory(this.store.getCoordinator()),
      keys,
      undefined,
      new DynamoNestLedger(createDocumentClient(), required("KADO_TABLE_NAME")),
    );

    return this.contextNest;
  };

  /**
   * The opt-in OHIR sync to an OpenHI API: writes queue into the outbox in the
   * table, and the scheduled recovery drains it. It reads the same key secret as
   * the nests (keys under `openhi:<label>`), so none without that secret.
   */
  private openHiSync: OpenHiSync | undefined;

  public readonly getOpenHiSync = (): OpenHiSync | undefined => {
    const keys = getNestKeys();

    if (!keys) {
      return undefined;
    }

    this.openHiSync ??= new OpenHiSync(
      new OpenHiOutbox(
        new DynamoOutboxStore(
          createDocumentClient(),
          required("KADO_TABLE_NAME"),
        ),
      ),
      {
        keys,
        connections: (id) =>
          this.store.getCoordinator().kadoOrgs.connections(id),
        orgs: async () =>
          (await this.store.getCoordinator().kadoOrgs.list()).map((o) => o.id),
      },
    );

    return this.openHiSync;
  };

  /**
   * Outbound MCP connectors' calls. They share the nest keys' secret (each
   * key kept for its own URL); the coordinator is the only holder, and no key
   * is passed to a worker.
   */
  private mcpTools: McpTools | undefined;

  public readonly getMcpTools = (): McpTools | undefined => {
    const keys = getNestKeys();

    if (!keys) {
      return undefined;
    }

    this.mcpTools ??= new McpTools({
      coordinator: this.store.getCoordinator(),
      keys,
    });

    return this.mcpTools;
  };

  private secretStore: SecretStore | undefined;

  /**
   * Logins QA runs may use: values in Secrets Manager under the
   * installation's prefix, names in the table. None without the prefix.
   */
  public readonly getSecrets = (): SecretStore | undefined => {
    const prefix = process.env.KADO_SECRET_PREFIX;

    if (!prefix) {
      return undefined;
    }

    this.secretStore ??= new SecretStore(
      createDocumentClient(),
      required("KADO_TABLE_NAME"),
      new AwsSecretValues(prefix),
      undefined,
      this.store.getCoordinator().kadoOrgs,
    );

    return this.secretStore;
  };
}
