import type { AgentAdapter, Discovery } from "./adapter";
import { ClaudeCodeAdapter, type ClaudeCodeConfig } from "./claude-code";
import { CodexAdapter, type CodexConfig } from "./codex";
import { FakeAgent } from "./fake";
import { OpenCodeAdapter, type OpenCodeConfig } from "./opencode";

export interface DiscoveredAgent {
  readonly adapter: AgentAdapter;
  readonly discovery: Discovery;
}

/**
 * Adapters available to a worker. First-party coding adapters are added here
 * as they land; the fake agent is always available for tests and diagnostics.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  public constructor(
    adapters: ReadonlyArray<AgentAdapter> = [new FakeAgent()],
  ) {
    for (const adapter of adapters) this.register(adapter);
  }

  public register(adapter: AgentAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`adapter ${adapter.id} is already registered`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  public get(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  public list(): Array<AgentAdapter> {
    return [...this.adapters.values()];
  }

  public async discoverAll(): Promise<Array<DiscoveredAgent>> {
    return Promise.all(
      this.list().map(async (adapter) => ({
        adapter,
        discovery: await adapter
          .discover()
          .catch((error: unknown): Discovery => ({
            installed: false,
            detail: error instanceof Error ? error.message : String(error),
          })),
      })),
    );
  }
}

export interface AgentsConfig {
  readonly claude?: ClaudeCodeConfig;
  readonly codex?: CodexConfig;
  readonly opencode?: OpenCodeConfig;
}

/**
 * The adapters a real worker offers, in preference order when an assignment
 * names no agent. The fake agent is only for tests and canaries.
 */
export const createRegistry = (
  config: AgentsConfig = {},
  options: { includeFake?: boolean } = {},
): AdapterRegistry =>
  new AdapterRegistry([
    new ClaudeCodeAdapter(config.claude),
    new CodexAdapter(config.codex),
    new OpenCodeAdapter(config.opencode),
    ...(options.includeFake ? [new FakeAgent()] : []),
  ]);
