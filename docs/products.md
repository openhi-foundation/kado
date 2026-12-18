# Building a product on Kado

`@kado/product` (with `@kado/product-coordinator` for the coordinator's half) is how a product composes Kado's packages the way products build on GraphFlow, without forking Kado.

```ts
import { defineProduct } from "@kado/product";

export const acme = defineProduct({
  name: "acme",
  roles: [designer], // beside Kado's built-in roles
  controls: [noDeletes], // run by Kado's guard and model proxy
  connectors: [tracker], // tools, secrets and egress hosts
  memoryProviders: [], // beside the default `dynamodb` one
  engines: [], // agent adapters beside Claude Code, Codex and OpenCode
  boardAdapters: [], // boards beside GitHub and Slack
  modelProviders: [], // model providers beside Bedrock, Anthropic and OpenAI
  audit: [], // hooks for memory, tasks, leases and budgets
  egressControls: [], // rules for what may leave Kado
  retention: {}, // expired(...) and forgotten(...) hooks
});
```

`defineProduct` rejects duplicate names, an egress host that isn't a plain hostname (no wildcard, IP address, scheme, port or path), a role that would replace a Kado built-in, and a memory provider named `dynamodb`, and a board adapter whose kind is one Kado ships (`github`, `slack`, `teams`, `memory`, `log`).

Compose it with Kado's packages:

| Piece            | Where it goes                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles            | `new Coordinator({ ...coordinatorOptionsOf(acme), ... })` (from `@kado/product-coordinator`). Every organization gets them, and can still override one by name.                                                                                                                                                                                                 |
| Memory providers | `routedMemory(dynamodb, choice, memoryProvidersOf(acme))` (from `@kado/product-coordinator`)                                                                                                                                                                                                                                                                    |
| Engines          | `engineRegistryOf(acme, agentsConfig)` for the worker                                                                                                                                                                                                                                                                                                           |
| Board adapters   | `boardAdaptersOf(acme)` (from `@kado/product-coordinator`) goes to `installBoardAdapters` (Lambda) or `boardAdapters` (local server). Each delivers status updates for tasks whose source `kind` matches; ingress for that kind is the product's own integration.                                                                                               |
| Connectors       | `egressHostsOf(acme)` lists their hosts; the worker guard adds them to each run's egress allowlist (pass the product as `Worker`'s `product` option). A tool with `access: "write"` is held for the reviewer, as `mcp__<connector>__<tool>`.                                                                                                                    |
| Controls         | `runControls(acme, action)` answers `allow`, `deny` or `hold`, as the guard does. The worker guard runs them on every tool call (kind `tool`, plus `command` for Bash and `network` for WebFetch), with the run's role as `role`: a deny stops the run, a hold goes to the reviewer. The model proxy runs them on each request that names a model (kind `model`), including a laptop's local model, and refuses a deny or a hold. |

`tests/fixture-product` is a minimal product built only on this surface. `build:all` builds and tests it in CI, so a change that breaks products fails in this repository first.

## Regulated deployments

A product that handles protected data supplies its own policies. Use the helpers in `@kado/product-coordinator` to connect these hooks to the coordinator and configure the worker model proxy separately.

| Hook                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelProviders`     | `new ModelProviderRegistry(modelProvidersOf(acme))` (from `@kado/product-coordinator`); an installation registers providers via `installModelProviders(modelProvidersOf(acme), { protectedData })` in the coordinator Lambda runtime and selects providers/policy with `KADO_ROUTER_PROVIDER`, `KADO_ROUTER_BASE_URL`, `KADO_ASSISTANT_PROVIDER`, `KADO_ASSISTANT_BASE_URL`, and `KADO_PROTECTED_DATA`. Unknown names fail rather than falling back, and `create(..., { protectedData: true })` refuses a provider that doesn't declare `protectedData`. Built-in `anthropic` and `openai` providers are text-only (router only); assistant and lead tool-calling turns require `bedrock` or a registered tool-capable provider.                                                                                                                                                                                                                                                                                                            |
| `audit`              | Pass `coordinatorOptionsOf(acme)` to the coordinator to audit task, lease, and budget operations. For memory, pass `memoryPolicyOf(acme, protectedOwner)` to `routedMemory` to audit supported reads, writes, deletes, and refused access. Hooks run in order before the operation. An exception stops the operation. Events contain identifiers and metadata, never note text or task contents. |
| Data-eligible stores | A memory provider registration declares `protectedData: true`. With `protectedOwner` set, an owner it returns true for is never routed to a provider that doesn't declare it; the call fails with `MemoryUnavailable`. The default `dynamodb` store is not declared eligible unless the policy sets `defaultProtectedData: true`, so a protected owner on it fails until an operator does. Cross-owner `compactions` leave out a protected owner's data from an undeclared store; `forget` still reaches every store, so erasure is complete (each delete is audited).                                                                                                                      |
| `egressControls`     | Call `installEgressControls(egressControlsOf(acme), { protectedOwner })` in the coordinator to filter Squid, Network Firewall, and DNS Firewall allowlists. The first refusal stops the check. Configure the worker model proxy separately as shown below. |
| `retention`          | `expired(owner, note)` is used by `applyRetention(memory, owner, hook)` to remove expired notes (call it from your own schedule; not scheduled by Kado yet). It accepts only the `routedMemory` wrapper, so every removal is audited; a raw provider is refused. `forgotten(event)` runs after `forget` so a product can forget a person in its own stores. The removal stands if it throws: `forget` then throws `ForgetFollowUpFailed` (with `removed`), or calls the policy's `onForgetFollowUpError` and returns the count. A retry finds nothing, so a product repairs its own stores from that error. |

### Worker model requests

Pass the product's controls explicitly when you construct the worker's proxy. The coordinator's allowlist configuration alone does not install these checks in the proxy.

```ts
import { ModelProxy } from "@kado/worker";

const proxy = new ModelProxy(upstreams, {
  controls: acme.controls,
  egressControls: acme.egressControls,
});
```

For policies that depend on the tenant, pass `{ owner, protectedData }` as the third argument to `proxy.open`. The proxy checks the upstream hostname with purpose `model` before adding provider credentials. A refusal, an invalid verdict, or a thrown error returns HTTP 403.

Use `@kado/product` for worker-side helpers such as `engineRegistryOf` and `runControls`. Keep `@kado/product-coordinator` on the coordinator side.
