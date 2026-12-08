# Kado chat

`kado chat` gives you the same assistant you talk to in Slack or GitHub, directly from your terminal, with the same roles, memory, board rules, and permissions.

## Sign in

```bash
kado login
```

Signs you in with GitHub via your browser. Your user token is stored separately from operator admin credentials (`kado logout` ends the session).

## Basic usage

```bash
kado chat                             # interactive session
kado chat "what is on the board?"     # single message
kado chat --continue "and Sam's?"     # continue last thread
kado chat --conversation cht_abc "thanks"
```

- **Confirmations:** Actions that require approval prompt `Do it in <org>? [y/N]` interactively, or accept `--yes` for non-interactive runs (`kado chat --conversation <id> --yes`).
- **JSON output:** Pass `--json` to get `{ conversationId, org, reply, actions, pending, confirmed }` for scripts and AI coding agents.

## How org selection works

The first match wins:
1. `--org <org>` flag
2. `KADO_ORG` environment variable
3. Current repo's `origin` owner (if it maps to one Kado org you belong to)
4. Default set via `kado config set org <org>`
5. Your only Kado org (if you belong to just one)

## Filing cards through the PM role

When you ask Kado to file work, its PM role checks for duplicates, groups small fixes, sizes each card to a single PR, adds clear `Why` / `What` / `Done when` sections, and sets the right board, column, labels, and sprint.

## Using `kado chat` from Claude Code or another agent

Have your local coding agent file tickets through `kado chat --json` instead of `gh issue create` so cards follow your org's board rules and PM sizing:

```bash
kado login
kado config set org acme
```

Add this snippet to `~/.claude/CLAUDE.md` (or your repo's `CLAUDE.md`):

```markdown
## Tickets go through Kado

- Use `kado chat --json "<what you want>"` to file or update cards instead of `gh issue create`.
- Report the links from `actions`. If anything is in `pending`, ask me first, then run `kado chat --json --conversation <conversationId> --yes`.
- Continue a thread with `--continue`.
```
