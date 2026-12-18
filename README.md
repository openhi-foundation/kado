<div align="center">
  <a href="https://docs.kado.openhi.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg" />
      <img alt="Kado" src="docs/assets/logo-light.svg" height="72" />
    </picture>
  </a>

  <h3>The open-source work factory.</h3>
  <p>
    Kado turns your boards, playbooks, and AI agents into an automated workforce.<br />
    Your team defines the work, the evidence it needs, and who signs off.
  </p>

  <p>
    <a href="https://docs.kado.openhi.org/introduction/"><strong>Introduction</strong></a> ·
    <a href="docs/first-task.md"><strong>Your first task</strong></a> ·
    <a href="docs/cli.md"><strong>CLI overview</strong></a> ·
    <a href="docs/self-hosting.md"><strong>Self-host on AWS</strong></a> ·
    <a href="docs/install.md"><strong>Local worker</strong></a> ·
    <a href="https://docs.kado.openhi.org/#access"><strong>OpenHI Cloud</strong></a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6366f1" alt="MIT License" /></a>
    <a href="https://github.com/openhi-foundation/kado/actions/workflows/ci.yml"><img src="https://github.com/openhi-foundation/kado/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://docs.kado.openhi.org"><img src="https://img.shields.io/badge/docs-kado_docs-14b8a6" alt="Docs" /></a>
    <a href="https://openhi.org"><img src="https://img.shields.io/badge/OpenHI-501(c)(3)_Nonprofit-f59e0b" alt="OpenHI 501(c)(3) Nonprofit" /></a>
  </p>
</div>

---

A vendor quotes $10,800 to renew a $10,000 annual contract. Kado can compare the terms, flag the 8% increase against your team's 5% threshold, and list the missing paperwork. The controller decides whether to approve the renewal. [Try the example in chat](docs/first-task.md) with sample records.

## What teams run on Kado

**Software delivery is the first built-in workflow.** For other work, teams configure [roles and playbooks](docs/roles.md), [workflows](docs/workflows.md), and connections to the tools they use. Here are some examples.

| Workflow | What Kado prepares | Who reviews it |
| --- | --- | --- |
| Vendor renewal | A price comparison, source references, and a checklist of missing records | Controller |
| Customer onboarding | A kickoff plan based on the sales handoff and onboarding playbook | Account owner |
| Quality assurance | Screenshots and steps to reproduce failures from an isolated browser session | QA lead |
| Software delivery | A pull request with verification results and cost | Code reviewer |

## How Kado works

Ask a question in [chat](docs/chat.md) and Kado can answer directly, without a worker or a repository. For recurring work, a workflow defines the steps, the evidence to collect, and who signs off.

```mermaid
flowchart LR
  Chat["Chat"] --> Coord["Coordinator"]
  Board["Board or external engine"] --> Coord
  Coord -->|Direct answer| Chat
  Coord -->|Software delivery| Worker["Worker in an isolated workspace"]
  Coord -->|Configured workflow| Provider["Workflow provider"]
  Worker -->|Tested change| Review["Human review"]
  Provider -->|Document and evidence| Review
```

- **Software delivery.** The coordinator checks the role, budget, and worker requirements. The built-in worker needs a repository. It runs the agent in isolation and returns a Git bundle. The coordinator opens a pull request for review. **Kado never merges on its own.**
- **Other workflows.** A compatible [workflow provider](docs/workflows.md#external-workflow-providers) can return a document without a repository or pull request. For example, a renewal workflow can send the comparison and missing records to the controller for a decision.

### Part of an open stack

- **What happens.** [GraphFlow](https://arxiv.org/abs/2605.14968) defines steps and swimlanes for people, Kado roles, and automations in GraphFlow Language (GFL).
- **How work runs.** Kado coordinates workers, tools, verification, and handoffs.
- **Why decisions were made.** [Organization memory](docs/org-memory.md) links decisions and rationale to their sources. Use built-in DynamoDB memory, [ContextNest](https://arxiv.org/abs/2607.02116), or another [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol) provider.

## Key capabilities

- **Chat and integrations.** Ask Kado in a connected Slack thread, through the [CLI](docs/cli.md), or from an [MCP client](docs/chat.md#mcp-v1mcp).
- **Shared skills.** Organization owners can publish reusable instructions and supporting files in a [skill library](docs/roles.md#share-skills-across-the-organization).
- **Agent runtimes and models.** Run Claude Code, Codex, or OpenCode with a [compatible model](docs/models.md) on local or cloud workers.
- **Documents and images.** Read [attachments](docs/images.md) such as PDFs, spreadsheets, and screenshots. A configured Designer role can also work with [Figma](docs/figma-write.md).
- **Security controls.** Separate OS users, a model proxy, guard hooks, and outbound scanning protect credentials and restrict what agents can do. See [Security](docs/security.md) for deployment-specific controls.
- **Work approaches.** Use the built-in [goal-driven approach](docs/goal-driven.md) to define constraints, acceptance criteria, and the expected deliverable.

## Quickstart

### Ask Kado in chat

If your team already uses Kado, install the standalone CLI and sign in with GitHub. Chat works without a local worker, Docker, Node, WSL, or a source checkout.

**macOS and Linux**

```bash
curl -fsSL https://dist.openhi.org/kado/install.sh | sh
```

**Windows x64** — Check [Windows installation](docs/install.md#windows-x64) for PowerShell and WinGet availability. Windows requires a release that includes `install.ps1`.

Once installed, try the renewal example. For a self-hosted team, follow the [profile instructions](docs/chat.md#more-than-one-installation) in place of `kado login`.

```sh
kado --version
kado login
kado chat 'Compare a $10,000 annual contract with a $10,800 quote. Our review threshold is 5%. Show the math. Only draft a reply.'
```

Look for an **$800 increase (8%)** that exceeds the 5% threshold. If you belong to multiple organizations, add `--org` with your org ID. Continue with [your first task](docs/first-task.md) to see what the controller reviews.

### Contribute a local worker

Follow [Install a local worker](docs/install.md) to prepare the container images, choose a model, and join a pool. With **CLI 0.2.2**, sign in before setup and pull the images yourself before starting the worker. Check `kado --help` for `guide` and `kado worker setup --help` for `--no-pull` to identify builds with guided setup.

### Try a workflow without signing in

From a source checkout, validate the sample design brief locally. You need [Bun](https://bun.sh) 1.4.5, Node 24, Git, and [jq](https://jqlang.org/).

```bash
git clone https://github.com/openhi-foundation/kado.git
cd kado
bun install --frozen-lockfile
bunx tsc --build packages/protocol packages/agents packages/product \
  packages/coordinator packages/worker packages/cli
example=$(mktemp)
jq '.workflows[] | select(.name == "design-brief") | .versions[0].workflow' docs/examples/workflows/registry.json > "$example"
bun packages/cli/lib/main.js workflows check --kind delivery --file "$example"
rm "$example"
```

Expect `"ok": true` and a summary of three steps. This checks the diagram locally. Running it requires a [configured provider](docs/workflows.md#organization-workflow-registry).

### Run a local coordinator for development

From the same checkout, use Docker for DynamoDB Local, or set `KADO_DYNAMODB_LOCAL_JAR` to the JAR path if you have Java. Run these commands in a development shell.

```bash
export KADO_HOME="$HOME/.kado-local"
bun packages/cli/lib/main.js local up
```

`local up` replaces the operator configuration in `KADO_HOME`. The separate directory protects your usual settings. Repeat the `export` in any other terminal where you want to run local operator commands. Press Ctrl-C to stop the coordinator and discard the in-memory database. See the [contributor checks](CONTRIBUTING.md#the-check-gate) for the full build and test suite, or [Self-hosting Kado](docs/self-hosting.md) for AWS.

## Self-Hosted vs. OpenHI Cloud

[OpenHI](https://openhi.org) publishes Kado under the [MIT license](LICENSE). You can run the coordinator yourself and connect your own services, or use OpenHI Cloud for managed hosting and integrations.

| | Self-Hosted | OpenHI Cloud |
| --- | --- | --- |
| **Hosting** | Deploy the coordinator to AWS and run workers on Fargate, VMs, or laptops. | Hosted and managed on OpenHI Cloud. |
| **Cost** | Pay your own AWS and model provider bills, and handle setup and maintenance yourself. | At-cost hosting, service, and tokens, plus an optional tax-deductible donation. |
| **Setup** | Deploy from a [source checkout on AWS](docs/self-hosting.md), or get help from OpenHI. | [TeamFlow](https://teamflow.com) (the cloud-hosted version of [GraphFlow](https://arxiv.org/abs/2605.14968)) and [ContextNest](https://promptowl.ai/contextnest/) by [PromptOwl](https://promptowl.ai) included out of the box. |
| **Context** | Built-in DynamoDB memory, or bring your own [ContextNest](https://promptowl.ai/contextnest/) / [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol) provider. | [ContextNest](https://promptowl.ai/contextnest/) built in for every organization. |
| **Automation** | Validate [GFL workflows](docs/workflows.md) locally and configure your own providers and connectors. | [TeamFlow](https://teamflow.com) included for automation, connectors, and dashboards. |

Request access to OpenHI Cloud (or self-hosting help) at **[docs.kado.openhi.org/#access](https://docs.kado.openhi.org/#access)**.

## Documentation

Start with the [Introduction](https://docs.kado.openhi.org/introduction/) or read the guides in this repository.

| Guide | What it covers |
| --- | --- |
| [Your first task](docs/first-task.md) | Compare a renewal quote in chat and review the evidence |
| [Kado chat](docs/chat.md) | Conversations, profiles, confirmations, JSON output, and MCP |
| [Kado CLI overview](docs/cli.md) | Commands for teammates, worker owners, and operators |
| [Install a local worker](docs/install.md) | Container images, model credentials, pool enrollment, and services |
| [Self-hosting Kado](docs/self-hosting.md) | AWS deployment, GitHub and Slack apps, Fargate pools, and upgrades |
| [Work approaches](docs/goal-driven.md) | Goals, constraints, acceptance criteria, and deliverables |
| [Documents and images](docs/images.md) | Attached files, screenshots, and generated images |
| [Working with Figma](docs/figma-write.md) | Reading frames and writing approved designs |
| [Board automation and approvals](docs/board-automation.md) | Ready columns, capacity, and human sign-off |
| [Kado orgs](docs/kado-orgs.md) | Sharing budgets and roles across connected accounts |
| [Roles and playbooks](docs/roles.md) | Defining a role and checking its requirements |
| [Bring-your-own workflows](docs/workflows.md) | GFL diagrams, workflow registries, and board bindings |
| [Models and compute](docs/models.md) | Work sizes, agent runtimes, models, and worker pools |
| [Organization memory](docs/org-memory.md) | Decisions, sources, approvals, and ContextNest |
| [Architecture](docs/architecture.md) | Coordinator, workers, agent adapters, protocol, and storage |
| [Security](docs/security.md) | Threat model, sandboxes, credentials, guards, and network controls |
| [Agent loops and hooks](docs/agent-loops.md) | Permissions, verification, and stopping conditions within a step |
| [Outside engines hand Kado a step](docs/engine-cards.md) | Assigning work through the API and retrieving the result |
| [Building a product on Kado](docs/products.md) | Extending roles, connectors, and controls |
| [Releasing](docs/releasing.md) | Semantic versioning, container images, and CLI releases |

Community & policies: [Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Security Policy](SECURITY.md) · [Trademarks](TRADEMARKS.md)

## Repository layout

| Path | What it is |
| --- | --- |
| `packages/protocol` | Shared types, lifecycle rules, egress rules, decoys, and outbound scanner |
| `packages/agents` | Agent adapter contract and adapters for Claude Code, Codex, and OpenCode |
| `packages/product` | Product-level roles, controls, connectors, memory providers, and engines |
| `packages/product-coordinator` | Coordinator integration for product roles, adapters, and policy |
| `packages/coordinator` | Tasks, leases, recovery, delivery, workflows, and GitHub/Slack integrations |
| `packages/aws` | AWS adapters for the coordinator's cloud-agnostic interfaces (empty until implementations move in) |
| `packages/worker` | Polling, journal, isolated workspaces, guard hooks, model proxy, and QA browser bridge |
| `packages/cli` | The `kado` CLI (`auth`, `worker`, `chat`, `org`, `board`, `pool`, `deploy`) |
| `infra/cdk` | AWS CDK stacks (`kado-data`, `kado-app`, `kado-worker`) |
| `infra/gcp` | Experimental OpenTofu infrastructure for GCP (infra-only; no Firestore runtime yet) |
| `infra/worker`, `infra/egress` | Multi-user worker container image and Squid egress sidecar image |
| `tests/scenarios` | End-to-end scenarios against a local coordinator, DynamoDB Local, and fake GitHub |
| `docs` | Public documentation and workflow examples |

## Telemetry

Kado sends **no telemetry** to OpenHI. Network destinations depend on the services, model providers, and integrations you configure. The CLI installer and `kado update` download binaries from `dist.openhi.org`, and `kado login` targets `https://api.kado.openhi.org` unless you pass `--url` or set `KADO_HOST`.

## License

MIT licensed; see [LICENSE](LICENSE). The Kado and OpenHI names and logos belong to OpenHI, Inc. and are not covered by the MIT license; see [TRADEMARKS.md](TRADEMARKS.md).

Built by **[OpenHI Foundation](https://openhi.org)** (501(c)(3)).
