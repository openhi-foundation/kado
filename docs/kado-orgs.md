# Kado orgs

A **Kado org** groups a team's accounts and settings across tools. For example, finance and operations can use different [roles](roles.md) and [workflows](workflows.md) while sharing a monthly budget and an approved set of [models](models.md).

## Shared settings

- Monthly spend cap (summed across all linked GitHub orgs)
- Working hours and board check-in schedule
- Roles, models, label prefixes, and role images
- QA logins and `qaPeopleCards` (optional QA on human-authored PRs)
- Figma connection and org-wide memory notes

You can connect one Slack workspace and multiple GitHub organizations. Each GitHub organization keeps its own repository settings, [board automation](board-automation.md), and worker pool bindings. An unlinked GitHub organization acts as its own Kado org.

## Connections

Each integration (`github`, `slack`, `figma`, `contextnest`, `mcp`, `openhi`) is tracked as a connection with its status (`pending`, `active`, `failed`, `revoked`). Secrets are stored in AWS Secrets Manager and never printed back.

## Set up a team

An installation operator can use the [CLI](cli.md) to create a team and link accounts. Replace the example identifiers with the ones from your installation. Skip connections you don't use.

```bash
kado org list
kado org create acme --name Acme --admin alice
kado org connect acme github acme-ops
kado org connect acme slack T0123456789
kado org show acme
kado org spend acme
```

Use `kado org show` to check connections, admins, and spend. For commands that take `<org>`, use the Kado org ID or a linked GitHub org login. On OpenHI Cloud, only authorized installation operators should use `KADO_CLOUD_OPERATOR=1`.

To add another administrator, run `kado org admins add acme bob`. To remove a GitHub connection, run `kado org disconnect acme github acme-ops`.

For additional setup, see [organization memory](org-memory.md), [Figma access](figma-write.md), [agent loops and hooks](agent-loops.md), or [how an external engine hands Kado a step](engine-cards.md).

## GitHub QA on human-authored cards

When a card Kado worked on enters **Testing**, Kado checks whether the workflow includes a QA step. To also test changes your teammates built, enable QA on their cards. Replace `acme` with your org ID.

```bash
kado org set acme --qa-people-cards on
```

For a teammate's issue, Kado looks for a linked, merged pull request in the same repository. It skips changes limited to docs, CI, or tests. When staging is ready, Kado tests the deployment using your org's QA logins and posts a report. The QA run leaves the card in place.

## Migrating older installs

For installations created before Kado orgs, preview and apply a safe migration:

```bash
kado org migrate
kado org migrate --apply
```
