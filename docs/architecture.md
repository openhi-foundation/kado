# Architecture

A [workflow](workflows.md) describes the steps, who owns them, and where people approve the work. Kado coordinates the work assigned to it. [Organization memory](org-memory.md) preserves decisions and their sources for future runs.

For example, a vendor renewal workflow might ask a worker to compile a checklist, then ask the controller to approve it. A software workflow might ask a worker for a tested change and a reviewer for sign-off. The deliverable and the approval process depend on the workflow.

```mermaid
flowchart TD
  Sources["Boards and chat"] -->|Verified webhooks| Ingress["Coordinator: Ingress & Queue"]
  Ingress --> Dispatch["Dispatch (roles, budgets, workflows)"]
  Dispatch --> Store[("DynamoDB, S3 & Secrets Manager")]
  Dispatch <-->|Claim, heartbeat, upload| Worker["Worker (AWS Fargate, VM, or laptop)"]
  Worker --> Sandbox["Isolated Sandbox (Guard + Model Proxy + Egress Proxy)"]
  Sandbox --> Agent["AI Agent Runtime (Claude Code, Codex, OpenCode)"]
  Store --> Publisher["Publisher (outbound scan)"]
  Publisher -->|Artifacts, PRs, comments, card moves, chat replies| Sources
```

This diagram follows a worker assignment on AWS. The coordinator can answer [chat questions](chat.md) directly. The built-in worker needs a repository, while a [workflow provider](workflows.md#external-workflow-providers) can deliver a document without one. An [external engine](engine-cards.md) can also hand Kado a single step through the API and read its outcome.

## Coordinator (`packages/coordinator`)

On AWS, the coordinator runs as Lambda functions behind API Gateway with SQS, DynamoDB, S3, and Secrets Manager. For development, [`kado local up`](cli.md) starts a local coordinator with an in-memory DynamoDB Local instance. Set `KADO_HOME` to a separate directory first so the local configuration leaves your usual operator settings intact.

- **Ingress:** Verifies GitHub and Slack webhook signatures, drops duplicates, and queues events.
- **Dispatch:** Turns events into tasks, selects a [role](roles.md) and [model](models.md), and enforces board rules, budgets, and working hours. Repository settings can tighten the organization’s [agent loop and hook policies](agent-loops.md).
- **API:** Handles worker enrollment, task claims, heartbeats, artifact uploads, and CLI routes.
- **Recovery:** Periodically expires dead leases, retries failed deliveries, and reconciles interrupted runs. Scheduled checks also handle opt-in [board automation](board-automation.md).
- **Publisher:** Runs the [outbound secret scan](security.md), posts workflow artifacts or opens/updates pull requests, moves board cards, and posts Slack replies.
- **Pools & Egress:** Scales Fargate worker containers on demand and syncs each org's egress allowlist to the proxy and firewall.

## Workers (`packages/worker`)

Workers poll the coordinator, claim tasks under a lease, and keep a local journal so they can recover from restarts. Workers run on AWS Fargate, VMs, or laptops, and the agent always runs in an isolated sandbox rather than directly on the host.

During a run, the worker takes the following steps.

1. Prepares a workspace and checks out a repository if the task requires one.
2. Starts a local **guard server** (`GuardServer`) and **model proxy** (so the agent never holds model API keys). When an assignment carries an `agentLoop` or `hooks` policy, the worker attaches a per-attempt `HookEngine` to the run's `GuardServer` grant (`attachHookEngine`) and exposes `/hook/<harness>/<event>` endpoints via harness shims. `GuardServer` enforces non-overridable security checks (secrets, decoys, egress, controls) first, then `HookEngine` evaluates active phase permissions (`evaluatePhasePermissions`) and GFL hook rules (`HookPolicySpec`), recording observed evidence and enforcing bounded stop gates.
3. Launches the agent under an unprivileged OS user with a minimal allowlisted environment.
4. Streams progress events and renews the lease while the agent works.
5. Returns a summary and any output artifacts. For repository changes, the worker sends a Git bundle to the coordinator. Workers never push directly to GitHub.

## Agent Adapters (`packages/agents`)

Adapters wrap **Claude Code**, **Codex**, and **OpenCode** behind one interface (`discover`, `validateConfig`, `run`, plus optional session export/import). Each adapter declares its capabilities (`guardHooks`, `centralHooks`); the worker advertises `"centralHooks"` when its configured profiles support it, only passes run secrets to adapters that support Kado's guard hooks, and fails closed (`SetupFailed`) if an assignment requires an `agentLoop` or `hooks` policy on an adapter without `centralHooks`.

## Protocol (`packages/protocol`)

The protocol defines shared types and rules without cloud or I/O dependencies. These include assignment lifecycle states, coordinator/worker messages, role/board/workflow/loop/hook schemas (`AgentLoopSpec`, `HookPolicySpec`, `tightenAgainstOrgBaseline`, `tightenPermissions`), `Stored*` storage compatibility schemas, egress rules, decoys, and the outbound scanner. Lease transitions use conditional writes so a worker that loses its lease can never overwrite a replacement's work.

## Product extensions

[Products](products.md) use `@kado/product` to add roles, controls, connectors and engines without forking Kado. The worker uses shared protocol contracts. The coordinator uses `@kado/product-coordinator` to install extensions such as memory providers, board adapters, and audit hooks.

## Storage

- **DynamoDB:** Single on-demand table (`pk`/`sk`) for tasks, assignments, workers, org/board/role config, Slack threads, and spend records, with TTLs on ephemeral events.
- **S3:** Git bundles, run logs, attachments, and QA screenshots.
- **Secrets Manager:** GitHub App keys, Slack credentials, model keys, and worker tokens.

## A worker assignment from start to finish

1. Someone moves a card to a ready column, assigns Kado, or mentions Kado in Slack.
2. The coordinator verifies the webhook and queues an assignment for the org's worker pool.
3. A worker claims the task and prepares a clean sandbox. The coordinator moves the card if the board maps a working column.
4. The agent runs behind the guard, model proxy, and egress proxy. If it needs a decision, it asks in the thread and pauses until answered.
5. The agent runs the workflow's verification checks, then the worker uploads the output artifacts or git bundle and summary report.
6. Publisher scans the output, delivers the artifact or opens/updates a pull request with a provenance summary, and moves the card to review when configured.
