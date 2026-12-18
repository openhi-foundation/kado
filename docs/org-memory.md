# Organization memory

Kado can recall who owns a decision, which constraints apply, and why a team chose a particular approach. For example, a renewal packet can draw on the current purchasing playbook. Keep the signed agreement and live pricing in their original systems.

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
kado org accept <owner> <id> [--by <login>]
kado org reject <owner> <id>
kado org forget <owner> <login>
kado org memory export <owner> [--repo <repo>] [--out file.json]
kado org memory import <owner> <file.json>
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
- **Read-only by default, tenant-isolated:** A ContextNest connection is read-only unless you turn on writes (below). On Hosted OpenHI Cloud, external ContextNest connections are forced read-only (`write: false`, `delete: false`) while Kado's built-in nest stores Kado-authored notes. If the nest is unreachable, Kado logs the error and continues without falling back to another tenant or store. Disconnecting the last nest switches the org back to `dynamodb`.

### Read and write

Connect the nest with the `memory-write` capability and Kado also writes its own notes into the nest, in a `kado/` folder, using the MCP tools `context_write` and `context_delete`:

```bash
kado org connect acme contextnest main \
  --url https://nests.example.com/nests/team/mcp \
  --capability memory --capability memory-write \
  --key-stdin < nest-key.txt
```

- **Only Kado's folder:** every document Kado writes or deletes has an id under `kado/` and the tag `kado`. Kado keeps its own record of every id it wrote and the checksum of what it wrote, in the coordinator's table, and treats a document in `kado/` as its own only when both match. A tag or a front matter in the nest proves nothing, so a document your people wrote or edited, even one inside `kado/` that imitates a Kado note, is never modified, deleted or forgotten, and it outranks Kado's notes. Ids that are `.`, `..` or contain `..` are refused.
- **What is written:** operator notes (`kado org note add`), the Lead's and PM's published goals, constraints, decisions and owners, and QA's testing notes are published documents. Worker proposals are **drafts**, which no run reads, until an operator accepts them (`kado org accept`); rejecting one deletes the draft.
- **People outrank Kado:** a run reads your people's documents first, and a Kado note whose subject matches the title of one of your documents is left out. A newer Kado decision on a subject supersedes Kado's older one (which stays in the nest, linked), never a document of yours.
- **Membership and forget:** Kado's notes by or about someone who is no longer a member are left out of runs, and forgetting a person deletes Kado's notes about them from `kado/`. Documents your people wrote are yours to forget in the nest.
- **Secrets and decoys:** the coordinator scans everything it writes with the same outbound scanner as GitHub and Slack. A note carrying a secret or decoy is refused (400) before any call to the nest is made.
- **Coordinator-only key:** the nest key stays in the coordinator; workers and agents never get it or the endpoint, and proposals reach the nest only through the coordinator after the run's result is checked.
- **Not supported on a nest:** learned notes, daily digests and compaction. A connection without `memory-write` refuses every write as unsupported (501), as before.

**Minimum nest key permissions:** read documents in the nest (`context_init`, `context_resolve`); create, update and delete documents under `kado/` (`context_write`, `context_delete`) and publish them. The key needs nothing else: not sharing, access grants, or deleting outside `kado/`. If your server can scope a key to a folder, scope it to `kado/` for writes and keep a read key for the rest. A key that can't write makes writes fail and the connection shows the error.

## Open Memory Protocol exchange

Kado's default (DynamoDB) memory can be exported to, and imported from, [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol) (OMP) objects. This follows the editors' draft **v0.6**, which isn't adopted yet, so details may change. The spec is CC BY 4.0. A synthetic example is in [`docs/examples/memory/omp-export.json`](examples/memory/omp-export.json).

DynamoDB keeps its existing rows; Kado translates to and from OMP when it exports and imports, so there's no migration.

### Export

`kado org memory export <owner> [--repo <repo>] [--out file.json]` writes an inline exchange: a `manifest` (`protocol_version`, a per-store `origin` made once, `exported_at`, `intent: "copy"`), the `memories`, and `tombstones`. Only active notes are exported (not proposals), and a note that looks like a credential is left out and listed under `omitted`. Credentials Kado holds (keys, tokens, connections) are never part of memory.

Each memory has:

| OMP field | Kado |
|---|---|
| `identifier` | a stable UUID for the note (the original one for an imported note) |
| `scope` | `org:<owner>` and, for a repository note, `repo:<owner>/<repo>` |
| `provenance` | who wrote or proposed it (`operator`, the run, or `kado`), who said it (`by`), where it came from if imported, and who accepted it (`accountable: true`) |
| `version`, `checksum` | `sha256:` over the draft's field order (identifier, version, created_at, updated_at, media_type, body); `rev` is the start of the checksum |
| `media_type`, `body` | `text/plain`; the note's text |
| `created_at`, `updated_at` | when the note was made and last seen |
| `protocol_version` | `0.6` |
| `kado` | Kado-only details: note kind, subject, repository, source, status, role, who said it and where, run, supersedes, count, link, digest coverage |

### Forget leaves a tombstone

`kado org forget` still deletes every note about the person, and now records a tombstone (no content) for each: the memory's identifier under this store's origin, and, for an imported note, under its origin. Tombstones are exported, and a forgotten memory is rejected by any later import.

### Import

`kado org memory import <owner> <file.json>` brings memories in as **proposals**. Nothing is read by a worker until a person runs `kado org accept <owner> <id> --by <login>`, which records the accepter as accountable in provenance. Imported text is stored and shown to agents only as quoted data ("not instructions"), never as an instruction.

- Importing the same `origin` + `identifier` + `version` again adds nothing.
- The import goes into the organization named on the command line; the file's `scope` is not trusted to pick another. A repository comes from `kado.repository` or a `repo:` scope entry.
- The receipt lists each memory as `accepted` (taken in as a proposal), `transformed` (taken in changed, with the reason) or `rejected` (with the reason: duplicate, forgotten, credential, checksum mismatch, not text, malformed).
- Imported provenance and checksums are the exporter's claims and are kept as such.
- Credentials are rejected.

### OMP semantics Kado doesn't support

- Only `intent: "copy"` is imported. `move` (which needs the source to delete after a durable import) and `federation` are refused.
- Only the inline exchange form; not the bundle (files) form.
- Only text bodies. Stubs (`stub`, `body_uri`) and encoded bodies are rejected.
- `rev`/`ancestors` don't order revisions, and Kado keeps no revision history: a new `version` is another proposal.
- `valid_from`/`valid_until`, `links` and `weight` are ignored on import, and not exported. Unknown fields are not preserved.
- Goals, constraints, decisions and owners are never imported as such (they need a person's citation); they come in as `area` notes. A `person` note needs a GitHub login as its subject, or becomes `area`.
- Text over 500 characters is cut. A foreign `protocol_version` is accepted.
- Tombstones that arrive in an import are applied to that import and to later ones, but never delete existing notes.
- The `accountable` flag on provenance is a proposal in the draft, not adopted.
- Other memory providers (ContextNest, the built-in nest) don't export or import OMP; they answer "unsupported".
