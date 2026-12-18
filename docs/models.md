# Models and compute

For a teammate requesting a renewal packet, the important choices are the result and the reviewer. The operator decides which computers and models can prepare it.

## What runs where?

| Term | What it controls | Example |
| --- | --- | --- |
| [Role](roles.md) | Instructions, work size, permitted runtimes and tools | Finance Operations compares a quote with a prior agreement. |
| Agent runtime | The program that carries out the task | Claude Code, Codex, or OpenCode |
| Model | The model the runtime calls | A model on your own machine or one accessed through a provider |
| Worker | The computer that runs the agent in isolation | A laptop, VM, or AWS Fargate task |
| Pool | A group of workers available for assignments | A team pool with browser tooling |

Workers use a model proxy so that agents can make approved requests without holding the provider's credentials. Review [security controls](security.md) before sending business records to a provider.

## Choose a work size

Use the amount of work and judgment involved to size a role. The same department might need several sizes.

| Size | Example task |
| --- | --- |
| `tiny` | Check whether a list contains a required document. |
| `small` | Turn meeting notes into a checklist. |
| `medium` | Compare a quote, an agreement, and a policy. |
| `large` | Investigate conflicting records across several departments. |
| `huge` | Analyze a large collection of long reports together. |

The guided worker setup lets you choose a maximum. A maximum of `medium` covers `tiny`, `small`, and `medium`. The worker still needs the role's tools and a compatible runtime. Increasing the size never grants access to another tool.

## Choose where to run work

- **Local models.** A [local worker](install.md) can use an OpenAI-compatible server such as Ollama or LM Studio through OpenCode. Plan for the machine's memory, availability, and power use. A laptop that goes to sleep cannot take new work.
- **Provider models.** A laptop or cloud worker can use a provider supported by its runtime and configuration. A worker running on your laptop can still send requests to a remote model.
- **Cloud workers.** For capacity independent of team laptops, [configure a pool](self-hosting.md) and assign your organization to it. Include both compute and model usage in your budget.

## Inspect the current configuration

These [CLI commands](cli.md) require operator access. Replace `acme` with your organization.

```bash
kado roles list acme
kado org models show acme
kado pool list
kado org spend acme
```

The organization catalog controls model choices for roles. The separate `kado models show` command reports installation settings for routing and assistant requests.

Kado filters models by the role's allowed agents and cost restrictions. It considers the requested size and the next available size above it. If neither is available, it considers the largest eligible size below. A role can prefer free models or restrict the choice to one cost class. Setting a default alone does not enforce a restriction.

## Adjust a default

For an organization using the built-in catalog, this example prefers the built-in local option for small tasks and Sonnet for medium tasks where the role allows them.

```yaml
settings:
  defaults:
    small: local
    medium: sonnet
```

**The upload replaces the organization's entire model configuration.** Save the existing YAML first, merge the changes into that file, and keep any other settings and models. An empty file restores the built-ins.

```bash
kado org models set acme --file models.yml
kado org models show acme
```

Try a card with sample data first. Check the evidence, time to completion, cost, and how much intervention the reviewer needed. If it waits for a worker, compare the role's size, tools, and allowed runtimes with the available pool. On a local worker, run `kado worker check`.
