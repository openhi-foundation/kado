# Organization memory

Kado remembers how your team works across repositories: goals, constraints, architectural decisions, area owners, reviewers, and flaky checks.

## What Kado stores

Memory records live in your organization's memory provider (DynamoDB by default, or an external [ContextNest](https://arxiv.org/abs/2607.02116) / [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol)-compatible store), never checked into git history.

- **Statements (`goal`, `constraint`, `decision`, `owner`):** Stored as structured OHIR resources (`Goal`, `Basic`, `Provenance`, `Person`, `Group`, `Organization`) validated with `@openhi/types`.
- **Operational notes (`person`, `area`, `flaky`, `testing`, `digest`):** Lightweight facts learned from webhooks (who helps on stuck PRs, who reviews each repo, which CI checks flake).

### Precedence & approval rules

- **People outrank Kado:** Kado never edits or supersedes an operator-authored note.
- **Verified citations only:** Lead and PM roles can publish statements only when they link to a GitHub comment or review written by the named person in your org. Worker `Note:` lines are saved as `proposed` until an admin accepts them.
- **Privacy by design:** Only org members and connected repos are tracked (no issue bodies, emails, or PHI). When someone leaves the GitHub org, their notes are filtered out immediately and removed with `kado org forget`.

## Managing memory from the CLI

```bash
kado org notes <owner> [--repo <repo>] [--digest]
kado org note add <owner> --kind decision --subject release --text "Ship on Thursdays" --by @sam --said <url>
kado org note remove <owner> <id>
kado org accept <owner> <id>
kado org reject <owner> <id>
kado org forget <owner> <login>
kado org digest revert <owner> <repo>
```

## How agents read memory

- Every run gets an `## About this organization` section capped at ~2 KB (operator notes first, then recent notes and the repo's daily compacted digest).
- Agents also get a read-only `kado-notes [--repo <repo>] [--subject <subject>]` CLI scoped to the run's lease so they can look up full notes on demand.
- Older learned notes (beyond the 15 most recent per repo) are compacted daily into a short prose digest; operator notes are never compacted.

## Connecting ContextNest (or another provider)

Memory sits behind `OrgMemoryProvider` (`dynamodb` by default, or `contextnest`). You can connect a hosted [PromptOwl](https://promptowl.ai) nest or self-hosted [ContextNest](https://arxiv.org/abs/2607.02116) server over MCP:

```bash
kado org connect acme contextnest main \
  --url https://nests.example.com/nests/team/mcp \
  --key-stdin < nest-key.txt
kado org set acme --memory-provider contextnest
kado org set acme --memory-selector '#engineering'   # optional; defaults to status:published
```

### How ContextNest integration works

- **Coordinator-only access:** The coordinator calls `context_init` and `context_resolve` using a nest-scoped bearer key stored in Secrets Manager. Workers and agents never receive the nest key or MCP endpoint.
- **Data, not instructions:** Resolved documents are fenced as data within the 2 KB run budget, and each document's version and checksum are recorded in `memorySources` on the assignment.
- **Read-only & tenant-isolated:** ContextNest connections are read-only (manage reviews and updates in your nest). If the nest is unreachable, Kado logs the error and continues without falling back to another tenant or store. Disconnecting the last nest switches the org back to `dynamodb`.
