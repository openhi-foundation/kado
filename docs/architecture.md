# Architecture

Kado splits into four packages: a **coordinator** that tracks work and enforces policy, **workers** that run coding agents in isolated sandboxes, **agent adapters** that wrap each CLI, and a shared **protocol** package.

```mermaid
flowchart TD
  Sources["GitHub & Slack"] -->|Verified webhooks| Ingress["Coordinator: Ingress & Queue"]
  Ingress --> Dispatch["Dispatch (roles, budgets, workflows)"]
  Dispatch --> Store[("DynamoDB, S3 & Secrets Manager")]
  Dispatch <-->|Claim, heartbeat, upload| Worker["Worker (AWS Fargate, VM, or laptop)"]
  Worker --> Sandbox["Isolated Sandbox (Guard + Model Proxy + Egress Proxy)"]
  Sandbox --> Agent["Coding Agent (Claude Code, Codex, OpenCode)"]
  Store --> Publisher["Publisher (outbound scan)"]
  Publisher -->|PRs, comments, card moves, Slack replies| Sources
```

## Coordinator (`packages/coordinator`)

Runs as AWS Lambda functions behind API Gateway (with SQS, DynamoDB, S3, and Secrets Manager), or locally via `kado local up` against DynamoDB Local.

- **Ingress:** Verifies GitHub and Slack webhook signatures, drops duplicates, and queues events.
- **Dispatch:** Turns events into tasks, picks the role and model tier, and enforces board rules, budgets, and working hours.
- **API:** Handles worker enrollment, task claims, heartbeats, artifact uploads, and CLI routes.
- **Recovery:** Runs every minute to expire dead leases, retry failed deliveries, and reconcile interrupted runs.
- **Publisher:** Runs the outbound secret scan ([security.md](security.md)), opens or updates pull requests, moves board cards, and posts Slack replies.
- **Pools & Egress:** Scales Fargate worker containers on demand and syncs each org's egress allowlist to the proxy and firewall.

## Workers (`packages/worker`)

Workers poll the coordinator, claim tasks under a lease, and keep a local journal so they can recover from restarts. Workers run on AWS Fargate, VMs, or developer laptops, and the agent always runs in an isolated sandbox rather than directly on the host.

For every run, the worker:
1. Creates a clean repository clone and worktree.
2. Starts a local **guard server** (PreToolUse/PostToolUse checks) and **model proxy** (so the agent never holds model API keys).
3. Launches the agent under an unprivileged OS user with a minimal allowlisted environment.
4. Streams progress events, heartbeats the lease, and uploads a git bundle and summary report when finished. Workers never push directly to GitHub.

## Agent Adapters (`packages/agents`)

Adapters wrap **Claude Code**, **Codex**, and **OpenCode** behind one interface (`discover`, `validateConfig`, `run`, plus optional session export/import). Each adapter declares its capabilities; the worker only passes run secrets to adapters that support Kado's guard hooks.

## Protocol (`packages/protocol`)

Shared types and rules with zero AWS or GitHub dependencies: assignment lifecycle states, coordinator/worker messages, role/board/workflow schemas, egress rules, decoys, and the outbound scanner. Lease transitions use conditional writes so a worker that loses its lease can never overwrite a replacement's work.

## Storage

- **DynamoDB:** Single on-demand table (`pk`/`sk`) for tasks, assignments, workers, org/board/role config, Slack threads, and spend records, with TTLs on ephemeral events.
- **S3:** Git bundles, run logs, attachments, and QA screenshots.
- **Secrets Manager:** GitHub App keys, Slack credentials, model keys, and worker tokens.

## End-to-end run flow

1. Someone moves a card to a ready column, assigns Kado, or mentions Kado in Slack.
2. Ingress verifies the webhook; Dispatch queues an assignment for the org's worker pool.
3. A worker claims the task, moves the card to working, and prepares a clean sandbox.
4. The agent runs behind the guard, model proxy, and egress proxy. If it needs a decision, it asks in the thread and pauses until answered.
5. The agent runs the repository's checks, then the worker uploads the git bundle and report.
6. Publisher scans the output, opens or updates a pull request with a provenance summary, and moves the card to review.
