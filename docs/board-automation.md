# Board automation and approvals

A team that prepares vendor renewals might keep two requests ready for work and leave the rest in a backlog. On GitHub Projects, Kado can suggest which cards to move next or move them automatically. The board controls when a card becomes eligible. Its [workflow](workflows.md) defines what to produce and who signs off.

## Keep a ready column stocked

Start with a project your installation can read and update. This example assumes your org has registered the `ops-checklist` workflow with steps `1` (draft), `2` (sign off), and `3` (complete), and configured its workflow provider. Use your own workflow name, step IDs, and project field values.

Save this as `board.md`. For an existing board, edit the full file so you retain its other settings and instructions.

```markdown
---
field: Status
ready: [Ready]
columns:
  working: Preparing
  review: Review
workflow:
  name: ops-checklist
  columns:
    Preparing: "1"
    Review: "2"
    Done: "3"
replenish:
  from: [Backlog, Icebox]
  targetReadyCount: 2
  maxPerSweep: 1
  mode: propose
---
For each renewal, list the documents received, flag missing evidence,
and send the checklist to the controller for sign-off.
```

As an installation operator, use the [CLI](cli.md) to apply the file. Replace `acme/7` with the GitHub organization and project number.

```bash
kado board list
kado board set acme/7 --file board.md
kado board list
```

Check the indexed and unreadable card counts. On the next scheduled check, if one card is ready and one eligible card is in Backlog, Kado can record a suggestion in the board's check-in history. In `propose` mode, the default when `replenish` is configured, the card stays in its original column.

- **Selection.** Kado looks for open issues with a title and description. It skips blocked cards, open dependencies, and cards assigned to people. Priority comes first, followed by the order in `from`.
- **Limits.** Kado counts eligible cards across the `ready` columns and targets the first one. It respects available work-in-progress slots, the org budget, and `maxPerSweep`.
- **Automatic moves.** Set `mode: auto` and apply the file again to let Kado move cards into Ready. This can start work. To stop replenishment, remove the `replenish` block and reapply the file.

## Ask for sign-off

Moving a card to **Review** makes it visible. The decision step in the workflow determines who can approve it. For example, the sample `ops-checklist` has an Operations Owner swimlane. Set `holders` on the workflow entry in the [registry](workflows.md#reading-a-workflow) to restrict that decision to the controller's login.

```json
{ "holders": { "operations-owner": ["alice"] } }
```

Without named holders, any organization member can respond. When the provider pauses this checklist for review, Alice can reply on the issue with one of the offered choices.

- `@kado rework: Include the missing insurance certificate` sends the checklist back for another pass.
- `@kado approved` accepts the checklist and advances it to the final step.

Other workflows can use different labels. Check the choices on the card before replying.

## GitHub software delivery

On a software project, the Lead can open a single fix card for a failing check shared by the default branch and multiple open pull requests. To opt in, add this block inside your software board's frontmatter and apply the file with `kado board set`.

```yaml
baseCi:
  enabled: true
  minBlockedPulls: 2
  maxOpenPullShas: 20
  maxCardsPerSweep: 1
```

These limits are the defaults once enabled. The Lead checks up to 20 distinct PR heads per repository, looks for the same failing check on at least two PRs and the default branch, and opens at most one new fix card per sweep. Kado checks for an existing fix and can start work when the Lead is available, the budget permits, and a work slot is free.

Kado uses the first defined `baseCi` policy in repository, board, then organization order. Set `enabled: false` to override an inherited policy. Without a policy this feature is off.

Before publishing or reviewing changes, Kado checks current GitHub activity. A newer commit or review can stop a stale follow-up. For stacked PRs, Kado preserves the PR's target branch.
