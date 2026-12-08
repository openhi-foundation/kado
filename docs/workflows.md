# Bring-your-own workflows

Organizations can register versioned [GraphFlow](https://arxiv.org/abs/2605.14968) (GFL) workflows and bind them to boards or individual cards. A workflow can produce a code change (ending in a pull request) or a standalone artifact such as a design brief, migration guide, or operations checklist.

## Organization workflow registry

Workflows live at the organization level and are managed with `kado workflows` (or `PUT /v1/admin/orgs/:owner/workflows`). See `docs/examples/workflows/registry.json` for a complete example.

- **Immutable versions:** Every workflow has a `name` and versioned GFL workflow objects. When a card starts, Kado pins the active version onto the run so later registry edits never disturb work in flight.
- **Swimlanes and roles:** Map each swimlane to a role, a person, or an automation so Kado knows whether to dispatch a worker role or ask a human approver. Configure human approvers in `holders` (for example, `"reviewer": ["alice"]`), or leave it unset so any org member can approve.
- **Step types:** Workflows use `task`, `decision`, `wait`, and `milestone` nodes. Decision edges carry outcome labels (`yes`, `no`, or custom labels such as `revise`), and milestones end the workflow.
- **Outputs:** `.code` produces a branch and pull request; artifact outputs (such as `.design-brief: :markdown`) post the artifact directly without opening a PR.
- **Engine:** Set `.engine` in diagram variables to `kado` (default) or `provider` (for external workflow engines such as a third-party workflow service).

## Default `software-delivery` workflow

Any board without a custom binding runs Kado's built-in `software-delivery` workflow, which includes `PM`, `Engineer`, `Lead`, `Reviewer`, `Delivery System`, and (when the board has a Testing column) `Acceptance Owner` swimlanes. You can export, customize, and upload your own version:

```bash
kado workflows show <org> --default > workflows.json
# edit workflows.json
kado workflows set <org> --file workflows.json
```

Common customizations:
- Remove the `Lead` decision step to skip Lead PR review.
- Set `.lead-max-rounds` to control how many rounds Lead runs before escalating to a person (default `3`; `0` escalates immediately).
- Remove the `Lead` swimlane or set `.lead-handles-stops: false` to route worker questions straight to people.
- Remove the `QA` / `Acceptance Owner` step to skip automated QA in Testing.
- Set `holders.reviewer` to name who Kado pings first for PR sign-off.

## Binding a workflow to a board or card

Bind a workflow in board settings by mapping board column names to workflow step IDs:

```json
{
  "workflow": {
    "name": "design-brief",
    "columns": { "Design": "draft", "Review": "approve", "Done": "accepted" }
  }
}
```

Individual cards can also opt into a specific workflow using a `workflow:<name>` label.

## External workflow providers

External engines (such as a third-party workflow service) integrate through the `WorkflowProvider` contract in `@kado/protocol`:

| Operation | Purpose |
| --- | --- |
| `capabilities()` | Reports supported workflows, versions, output types (`code` or `artifact`), and resume support. |
| `start(request)` | Idempotently starts a workflow run for a card at a pinned version and step. |
| `inspect(runId)` | Returns current status (`running`, `waiting_for_approval`, `succeeded`, `failed`, `canceled`), step, artifacts, and evidence. |
| `resume(request)` | Resumes a waiting decision step with the chosen edge label and feedback. |
| `cancel(runId)` | Cancels an active run. |

At decision steps, Kado pings the responsible swimlane's role with the available choices. Reply `@kado <label>` (optionally `: <feedback>`) to advance the workflow, or `@kado cancel` to stop it. All starts, resumes, and side effects are idempotent so retries and restarts never duplicate work.
