# Bring-your-own workflows

A workflow defines how work moves between people and automation. For the [vendor renewal](first-task.md), a finance specialist prepares a packet, the controller checks the evidence, and the controller approves it or asks for changes. The output is the reviewed packet. Software teams can use the built-in `software-delivery` workflow to deliver a pull request.

Use [GraphFlow Language (GFL)](https://arxiv.org/abs/2605.14968) to describe the steps. Kado coordinates execution and tracks the result. A [role](roles.md) describes who does the work. [Agent loops and hooks](agent-loops.md) govern what a worker can do within a step.

## Organization workflow registry

The registry holds named, versioned workflows. The [example registry](examples/workflows/registry.json) contains a design brief and an operations checklist. Both examples use a sample provider named `acme`. To run them, your installation needs a compatible [workflow provider](#external-workflow-providers) registered under the name in the diagram.

Run `kado workflows check --help` to confirm your [CLI version](cli.md#check-your-version) supports local checks. You can validate a diagram without a provider or sign-in. Save the registry as `registry.json` and use [jq](https://jqlang.org/) to extract just the design brief blueprint.

```bash
jq '.workflows[] | select(.name == "design-brief") | .versions[0].workflow' registry.json > design-brief.json
kado workflows check --kind delivery --file design-brief.json
```

Expect `"ok": true` and a summary of three steps. The CLI checks one GFL diagram or JSON blueprint at a time. You still need to confirm provider availability and register the workflow before running it.

### Reading a workflow

- **Version.** Kado pins the active version when a run starts. Later changes apply to new runs.
- **Swimlanes.** Declare roles in `swimlanes` and refer to them with `swimlane` on each step. Update older JSON that uses `lane`. Keep people's logins in the registry's `holders` map. For example, `"holders": { "reviewer": ["alice"] }` restricts that decision to Alice. Without named holders, any organization member can respond.
- **Steps.** A `task` describes work, a `decision` offers choices, a `wait` pauses progress, and a `milestone` ends the workflow. Decision edges can use labels such as `yes` and `revise`.
- **Output.** Declare one output. A provider can return an artifact such as `".design-brief": ":markdown"` for publication on the card without a pull request. Use `.code` for a code change.
- **Engine.** A diagram with `.provider` defaults to the provider engine. Without a provider, `.engine` defaults to `kado`, the built-in software delivery path.

## Binding a workflow to a board or card

In the design brief workflow, a designer drafts the brief and a reviewer approves it or sends it back for revisions. In board settings, map each column to the corresponding step ID from the registry.

```json
{
  "workflow": {
    "name": "design-brief",
    "columns": {
      "Design": "1",
      "Review": "2",
      "Done": "3"
    }
  }
}
```

A card's `workflow:<name>` label overrides the board setting. For example, `workflow:ops-checklist` selects the registered operations checklist. See [board automation](board-automation.md) for what triggers work.

When the design brief reaches review, the named reviewer can reply `@kado yes` to accept it or `@kado revise: Include the accessibility requirements` to return it to drafting. Use the choices shown on the card. Reply `@kado cancel` to stop the run.

## External workflow providers

The installation must supply a `WorkflowProvider` implementation. Adding a name to the registry alone cannot connect an external service. If Kado reports `no provider "acme"`, ask your operator which provider the installation supports and match the diagram's `.provider` and `.provider-workflow` to it.

The `WorkflowProvider` contract in `@kado/protocol` defines these operations.

| Operation         | Purpose                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `capabilities()`  | Reports supported workflows, versions, output types (`code` or `artifact`), and resume support.                               |
| `start(request)`  | Idempotently starts a workflow run for a card at a pinned version and step.                                                   |
| `inspect(runId)`  | Returns current status (`running`, `waiting_for_approval`, `succeeded`, `failed`, `canceled`), step, artifacts, and evidence. |
| `resume(request)` | Resumes a waiting decision step with the chosen edge label and feedback.                                                      |
| `cancel(runId)`   | Cancels an active run.                                                                                                        |

## Launching a workflow from chat

On installations with a GraphFlow runtime connector, ask in [Kado chat](chat.md), Slack, or Teams to find a registered workflow. Try “Which workflow prepares a design brief, and what inputs does it need?”

1. The assistant uses `find_workflows` and `workflow_inputs` to match your request and ask for any missing required inputs. Diagram variables named `.input-<name>` supply defaults.
2. The runtime must report the selected version as both approved and verified. A workflow that crosses an external boundary, contains a decision step, or deploys a schedule also requires a person's confirmation. Kado checks eligibility again when you confirm.
3. `launch_workflow` starts a run or deploys a scheduled trigger with `mode: schedule`. The originating thread receives the run ID, status, and any approval requests.

These tools are available when the installation supplies a `GraphflowRuntime` to `assistantTools`.

## Customizing the built-in workflow

If neither the card nor the board specifies a workflow, Kado looks for `software-delivery` in your organization's registry. If the registry has no entry by that name, Kado uses the built-in version.

The built-in workflow guides a code change through review. It includes swimlanes for PM, Engineer, Lead, Reviewer, and Delivery System. Boards with a Testing column also include an Acceptance Owner swimlane.

Managing the registry requires operator access and an installation that advertises `gfl-workflows`. Inspect the current registry first. The `--default` export contains only the built-in template. Replace `acme` with your organization.

```bash
kado workflows show acme
kado workflows show acme --default > workflows.json
```

Edit `workflows.json` and include any other workflows you want to keep. **Uploading the file replaces the entire registry.**

```bash
kado workflows set acme --file workflows.json
kado workflows show acme
```

### Common customizations

- Remove the `Lead` decision step to skip Lead PR review.
- Set `.lead-max-rounds` to control how many rounds Lead runs before escalating to a person (default `3`; `0` escalates immediately).
- Remove the `Lead` swimlane or set `.lead-handles-stops: false` to route worker questions straight to people.
- The `update-base` step (a task whose title names the base branch) turns on base-branch updates; set `.base-updates` to `failure` (default: only when a failed check looks caused by the base) or `behind`. Without that step Kado never merges the base in.
- Set `.hold-unverified: false` to stop holding a PR as a draft when a required check hasn't run, and `.wait-ready-checks: false` to ask people for review before the full suite has finished when the Lead reads PRs.
- Set `.lead-budget-skip: hold` to keep a PR a draft when the Lead can't read it for budget, instead of leaving it to a person (default `ask`).
- The Reviewer decision about a Jr Engineer's PR, and the Sr Engineer step on its `no` path, are the takeover gate. Remove the decision to skip the gate.
- A board's step-to-column map decides where cards move: Working and Stuck follow the mapped Working column, Review the mapped Review column, and a merged task goes to a mapped Testing column. A state with no mapped column isn't moved to.
- Remove the `QA` / `Acceptance Owner` step to skip automated QA in Testing.
- Set `holders.reviewer` to name who Kado pings first for PR sign-off.

## Agent loops and hooks

For controls inside a worker's assignment, see the [agent loops and hooks reference](agent-loops.md).

- <span id="gfl-agent-loops-loop"></span><span id="diagram-and-phase-variables"></span>[Loop phases and permissions](agent-loops.md#diagram-and-phase-variables)
- <span id="central-hook-workflows-hooks"></span><span id="hook-actions-and-precedence"></span><span id="hook-step-variables-hookvarsschema"></span>[Hook actions, precedence, and variables](agent-loops.md#central-hook-workflows-hooks)
- <span id="organization-to-repository-monotonic-tightening"></span>[Organization policy and repository overrides](agent-loops.md#organization-to-repository-monotonic-tightening)
- <span id="cli-commands"></span>[CLI commands for validation and configuration](agent-loops.md#cli-commands)
