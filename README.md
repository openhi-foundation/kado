<div align="center">
  <a href="https://kado.openhi.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg" />
      <img alt="Kado" src="docs/assets/logo-light.svg" height="72" />
    </picture>
  </a>

  <h3>The open-source work factory.</h3>
  <p>
    Turn your boards, playbooks, and coding agents into an automated workforce.<br />
    Assign roles, run <strong>Claude Code</strong>, <strong>Codex</strong>, or <strong>OpenCode</strong> in isolated sandboxes, and review every PR before it merges.
  </p>

  <p>
    <a href="https://kado.openhi.org"><strong>Website &amp; Docs</strong></a> ·
    <a href="docs/self-hosting.md"><strong>Self-Host on AWS</strong></a> ·
    <a href="docs/install.md"><strong>Local Worker</strong></a> ·
    <a href="https://kado.openhi.org/#access"><strong>OpenHI Cloud</strong></a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6366f1" alt="MIT License" /></a>
    <a href="https://github.com/openhi-foundation/kado/actions/workflows/ci.yml"><img src="https://github.com/openhi-foundation/kado/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://kado.openhi.org"><img src="https://img.shields.io/badge/docs-kado_docs-14b8a6" alt="Docs" /></a>
    <a href="https://openhi.org"><img src="https://img.shields.io/badge/OpenHI-501(c)(3)_Nonprofit-f59e0b" alt="OpenHI 501(c)(3) Nonprofit" /></a>
  </p>
</div>

---

Move a card into a ready column (or mention Kado in Slack), and Kado picks it up in a clean sandbox, runs your coding agent, verifies its work, and opens a pull request for your team to review. **Kado never merges on its own.**

## What teams run on Kado

Because you define the roles, playbooks, and connected tools, Kado works across engineering, QA, and back-office operations:

| Workflow | How Kado helps |
| --- | --- |
| **Software development** | Move a bug or feature card into the ready column. Kado writes the change, runs the test suite, and opens a pull request with cost and provenance. |
| **Quality assurance** | Test a feature against staging in an isolated headless Chromium browser. Kado posts screenshots of what passed and concrete repro steps for failures. |
| **Customer onboarding** | Read the sales handoff and your onboarding playbook, draft a kickoff plan for the account owner to approve, and prepare the handoff. |
| **Back-office operations** | Take repetitive admin work off your team's plate: prep vendor onboarding packets, reconcile invoices, audit compliance checklists, or draft weekly status reports for sign-off. |

## How Kado works

```mermaid
flowchart LR
  Sources["GitHub Boards & Slack"] -->|Verified webhooks| Coord["Coordinator<br/>(Roles, Budgets, Workflows)"]
  Coord <-->|Claim, lease, upload| Worker["Worker<br/>(AWS Fargate, VM, or Laptop)"]
  Worker --> Sandbox["Isolated Sandbox<br/>(Guard + Model Proxy + Egress Proxy)"]
  Sandbox --> Agent["Coding Agent<br/>(Claude Code, Codex, OpenCode)"]
  Coord -.->|Recall WHY| Memory[("ContextNest /<br/>Open Memory Protocol")]
  Coord -.->|Follow WHAT| GFL["GraphFlow (GFL)<br/>Workflows"]
  Coord -->|Outbound scan + PRs, comments, Slack| Sources
```

1. **Trigger:** Someone moves a card into a ready column, assigns Kado, or mentions Kado in Slack.
2. **Claim:** The coordinator queues the task; a worker claims it under a lease and creates a clean checkout.
3. **Execute:** The agent runs as an unprivileged OS user behind Kado's guard hooks, model proxy (no raw API keys in the sandbox), and egress allowlist.
4. **Handoff:** Workers never push directly to GitHub. They upload a git bundle; the coordinator runs an outbound secret scan, opens a pull request with provenance, and moves the card to review.

If the agent needs a decision, it asks in the thread and pauses until a teammate replies.

### Part of an open stack

- **WHAT: Workflows ([GraphFlow](https://arxiv.org/abs/2605.14968)):** Apache-2.0 GraphFlow Language (GFL) defines the steps and swimlanes across people, Kado roles, and automations.
- **HOW: Automation (Kado):** Executes the work across specialized agent workers, roles, and tools, routing finished work for review.
- **WHY: Context ([ContextNest](https://arxiv.org/abs/2607.02116)):** Holds playbooks, decisions, and rationale, reviewed by people and linked back to the source. Works with ContextNest or any [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol)-compatible store (plus built-in DynamoDB memory).

## Key capabilities

- **Any coding agent & model provider:** Runs **Claude Code**, **Codex**, or **OpenCode** against Anthropic, AWS Bedrock, OpenAI, OpenRouter, or local models (Ollama, LM Studio, vLLM).
- **Documents & images:** Reads PDFs, Word docs, Excel/CSVs, Markdown, HTML, screenshots, and Figma links attached to issues or Slack threads, and generates design images on demand ([docs/images.md](docs/images.md)).
- **Defense-in-depth security:** Separate OS users (`node`, `agent`, `browser`), isolated `qa-secrets.env` behind a filtering MCP bridge, three-layer guard, decoy credentials, outbound secret scan, and Squid/DNS egress controls ([docs/security.md](docs/security.md)).
- **Custom roles & development approaches:** Ship with `goal-driven` built in (or add your own approach per org or card), customize roles, and edit the default `software-delivery` workflow ([docs/goal-driven.md](docs/goal-driven.md), [docs/workflows.md](docs/workflows.md)).
- **Run workers anywhere:** Deploy serverless AWS Fargate pools in your own AWS account, attach macOS/Linux laptops or VMs, or use turnkey **OpenHI Cloud**.

## Quickstart

### Attach a local worker or use `kado chat` (macOS / Linux)

No git checkout, Node, or CDK required:

```bash
curl -fsSL https://dist.openhi.org/kado/install.sh | sh
kado auth login
kado worker setup
```

See [docs/install.md](docs/install.md) for container runtime, local models, and background service options, or [docs/chat.md](docs/chat.md) for `kado chat`.

### Run locally without AWS (or self-host on AWS)

Requires [bun](https://bun.sh) 1.4, Node 24, `git`, and Docker (or Java with DynamoDB Local):

```bash
git clone https://github.com/openhi-foundation/kado.git
cd kado
bun install
bun run build:all
bun packages/cli/lib/main.js local up
```

To deploy the coordinator and Fargate worker pools into your own AWS account, follow [docs/self-hosting.md](docs/self-hosting.md).

## Self-Hosted vs. OpenHI Cloud

[OpenHI](https://openhi.org) is a 501(c)(3) nonprofit. Kado carries the same **MIT license** whether you self-host or run on **OpenHI Cloud** (no cut-down edition or feature paywall).

| | Self-Hosted | OpenHI Cloud |
| --- | --- | --- |
| **Hosting** | Run Kado in your own AWS account, VMs, or laptops. | Hosted and managed on OpenHI Cloud. |
| **Cost** | Pay your own AWS and model provider bills, and handle setup and maintenance yourself. | At-cost hosting, service, and tokens, plus an optional tax-deductible donation. |
| **Setup** | Deploy with `kado deploy` ([self-hosting guide](docs/self-hosting.md)), or get help from OpenHI. | [TeamFlow](https://teamflow.com) (the cloud-hosted version of [GraphFlow](https://arxiv.org/abs/2605.14968)) and [ContextNest](https://promptowl.ai/contextnest/) by [PromptOwl](https://promptowl.ai) included out of the box. |
| **Context** | Built-in DynamoDB memory, or bring your own [ContextNest](https://promptowl.ai/contextnest/) / [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol) provider. | [ContextNest](https://promptowl.ai/contextnest/) built in for every organization. |
| **Automation** | Apache-2.0 GraphFlow Language (GFL) workflows (bring your own connectors). | [TeamFlow](https://teamflow.com) included for automation, connectors, and dashboards. |

Request access to OpenHI Cloud (or self-hosting help) at **[kado.openhi.org/#access](https://kado.openhi.org/#access)**.

## Documentation

Full searchable docs live at **[kado.openhi.org](https://kado.openhi.org)** and in `docs/`:

| Guide | What it covers |
| --- | --- |
| [Self-hosting](docs/self-hosting.md) | AWS deployment, GitHub & Slack apps, Fargate pools, costs, upgrading, and teardown |
| [Install a local worker](docs/install.md) | Single-binary CLI install, Docker/OrbStack sandbox, local models, and background service |
| [Development approaches](docs/goal-driven.md) | Goal-Driven Development (Goals, Constraints, Context) and pluggable approaches |
| [Documents & images](docs/images.md) | Reading attached PDFs/docs/spreadsheets/images and generating design visuals |
| [Bring-your-own workflows](docs/workflows.md) | Customizing `software-delivery`, swimlanes, and GFL workflow registries |
| [Kado chat](docs/chat.md) | Using `kado chat` interactively or from coding agents via `--json` |
| [Working with Figma](docs/figma-write.md) | Reading Figma frames and writing approved designs back to Figma |
| [Architecture](docs/architecture.md) | Coordinator, workers, agent adapters, protocol, and DynamoDB/S3 layout |
| [Kado orgs](docs/kado-orgs.md) | Linking Slack workspaces and multiple GitHub orgs under shared budgets and roles |
| [Organization memory](docs/org-memory.md) | Statements, operational notes, approval rules, and connecting ContextNest |
| [Security](docs/security.md) | Threat model, OS-user sandboxes, credential boundaries, guards, egress, and decoys |
| [Releasing](docs/releasing.md) | Semantic versioning, GHCR images, and CLI releases |

Community & policies: [Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Security Policy](SECURITY.md) · [Trademarks](TRADEMARKS.md)

## Repository layout

| Path | What it is |
| --- | --- |
| `packages/protocol` | Shared types, lifecycle rules, egress rules, decoys, and outbound scanner |
| `packages/agents` | Agent adapter contract and adapters for Claude Code, Codex, and OpenCode |
| `packages/coordinator` | Tasks, leases, recovery, delivery, workflows, and GitHub/Slack integrations |
| `packages/worker` | Polling, journal, clean checkouts, guard hooks, model proxy, and QA browser bridge |
| `packages/cli` | The `kado` CLI (`auth`, `worker`, `chat`, `org`, `board`, `pool`, `deploy`) |
| `infra/cdk` | AWS CDK stacks (`kado-data`, `kado-app`, `kado-worker`) |
| `infra/worker`, `infra/egress` | Multi-user worker container image and Squid egress sidecar image |
| `tests/scenarios` | End-to-end scenarios against a local coordinator, DynamoDB Local, and fake GitHub |
| `docs` | Public documentation and workflow examples |

## Telemetry

Kado sends **no telemetry** to OpenHI. Your installation talks only to GitHub, Slack, your model provider, and your AWS account. The CLI installer and `kado update` download binaries from `dist.openhi.org`, and `kado auth login` targets `https://api.kado.openhi.org` unless you pass `--url` or set `KADO_HOST`.

## License

MIT licensed; see [LICENSE](LICENSE). The Kado and OpenHI names and logos belong to OpenHI, Inc. and are not covered by the MIT license; see [TRADEMARKS.md](TRADEMARKS.md).

Built by **[OpenHI Foundation](https://openhi.org)** (501(c)(3)).
