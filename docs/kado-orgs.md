# Kado orgs

A **Kado org** represents your team. It connects one Slack workspace to one or more GitHub organizations so shared settings live in one place:

- Monthly spend cap (summed across all linked GitHub orgs)
- Working hours and board check-in schedule
- Roles, models, label prefixes, and role images
- QA logins and `qaPeopleCards` (optional QA on human-authored PRs)
- Figma connection and org-wide memory notes

Repo-specific settings, boards, and worker pool bindings stay on each GitHub organization. A GitHub org not yet linked to a Kado org works on its own automatically.

## QA on human-authored cards

Kado automatically QAs its own cards when they enter Testing. To run the same staging QA pass on cards your teammates built:

```bash
kado org set <org> --qa-people-cards on
```

Kado finds the linked merged PRs, tests the deployed environment using your org's QA logins, and posts a report on the card (skipping docs-only, CI-only, or test-only PRs). It never moves or closes the card.

## Connections

Each integration (`github`, `slack`, `figma`, `contextnest`) is tracked as a connection with its status (`pending`, `active`, `failed`, `revoked`). Secrets are stored in AWS Secrets Manager and never printed back.

## Common commands

Every `<org>` argument accepts either a Kado org ID or any linked GitHub org login:

```bash
kado org list
kado org show acme
kado org create acme --name Acme
kado org connect acme github acme-eng
kado org connect acme slack T0123456789
kado org disconnect acme github acme-eng
kado org admins add acme alice
kado org spend
pbpaste | kado org figma acme
kado org connect acme contextnest main --url https://<server>/nests/<id>/mcp --key-stdin < nest-key.txt
```

See [Organization memory](org-memory.md) for connecting ContextNest or an Open Memory Protocol-compatible store.

## Migrating older installs

For installations created before Kado orgs, preview and apply a safe migration:

```bash
kado org migrate
kado org migrate --apply
```
