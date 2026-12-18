# Agent loops and hooks

A [delivery workflow](workflows.md) assigns steps to people and automation. An agent loop controls how a worker carries out its own step. Hooks apply rules at individual events, such as a tool call or an attempt to finish.

For example, a team can restrict the first phase to reading source documents, allow drafting in the next phase, and require evidence before the agent finishes. The controller's decision to approve the completed packet belongs in the delivery workflow.

Use this reference when configuring [worker roles](roles.md) and execution policies. A worker must support central hooks to accept an assignment that requires a loop or hooks. See [CLI commands](#cli-commands) to check files before applying them.

## GFL agent loops (`loop`)

Define a loop as a GraphFlow Language (GFL) diagram or GFL JSON. Kado compiles it to `AgentLoopSpec` (`packages/protocol/src/agent-loop.ts`). Delivery fields such as `outputs` and `.engine` are optional for a loop.

When `--ooda-default on` is enabled on an organization, unconfigured `code` runs use the built-in OODA loop (`observe`, `orient`, `decide`, `act`, `verify`, `done`, `hold`).

### Diagram and phase variables

Steps use `[task]`, `[decision]`, `[wait]`, and `[milestone]` node kinds. Decision edges carry `proceed`, `retry`, or `hold` labels (or GFL `yes`/`no`/`maybe` ports renamed with `<port>-label`).

Diagram-level variables (`readAgentLoop`):

| Variable          | Type / Values                                    | Default | Notes                                               |
| ----------------- | ------------------------------------------------ | ------- | --------------------------------------------------- |
| `.max-cycles`     | integer `1..20`                                  | `3`     | Maximum loop-back cycles before failing closed.     |
| `.session-mode`   | `single-session-hooks`, `phase-sessions`, `auto` | `auto`  | How the worker drives phases across agent sessions. |
| `.hook-workflows` | list of hook policy slugs (max `20`)             | `[]`    | Named repository hook policies scoped to this loop. |

Step-level variables (`PhaseVarsSchema`):

| Variable            | Type / Values                                   | Default              | Notes                                                                                     |
| ------------------- | ----------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------- |
| `.phase`            | string (`1..64` chars)                          | slugified step title | Phase identifier used by hook filters and overrides.                                      |
| `.writes`           | `deny`, `artifacts-only`, `scoped`, `workspace` | `deny`               | File write authority during the phase.                                                    |
| `.writable-globs`   | list of relative globs (max `50`)               | `[]`                 | Workspace-relative globs (`..`, drive letters, leading `/`, and NUL rejected).            |
| `.shell`            | `deny`, `read-only`, `verify-only`, `workspace` | `read-only`          | Shell execution authority during the phase.                                               |
| `.allowed-shell`    | list of regex patterns (max `50`)               | `[]`                 | Additional `SafeRegexPattern` patterns permitted for shell commands.                      |
| `.network`          | `deny`, `egress-allowlist`                      | `egress-allowlist`   | Network mode inside Kado's egress boundary.                                               |
| `.disallowed-tools` | list of tool names/categories (max `50`)        | `[]`                 | Tools explicitly blocked during the phase.                                                |
| `.require-evidence` | list of evidence tokens (max `20`)              | `[]`                 | Evidence tokens required before advancing forward out of the phase.                       |
| `.skills`           | list of slugs or `{ name, inject }` (max `30`)  | `[]`                 | Phase skills (`inject`: `always` or `on-match`).                                          |
| `.checks`           | list of `StepCheck` objects (max `20`)          | `[]`                 | `{ name, command?, mode: "advisory" \| "required", runIn: "agent" \| "worker" \| "ci" }`. |
| `.hooks`            | list of hook rule slugs (max `20`)              | `[]`                 | Hook rule identifiers associated with the phase.                                          |
| `.max-iterations`   | integer `1..20`                                 | `3`                  | Iteration bound for the phase.                                                            |
| `.model-size`       | `ModelSize` keyword                             | unset                | Optional model size override for the phase.                                               |
| `.instructions`     | string (max `10000` chars)                      | unset                | Additional instructions injected for the phase.                                           |

## Central hook workflows (`hooks`)

Central hook workflows compile GFL diagrams into `HookPolicySpec` rules (`packages/protocol/src/hooks.ts`) enforced uniformly across agent harnesses. Milestone nodes are ignored during rule compilation.

### Hook actions and precedence

Each non-milestone step declares its decision through `action.calls` (or `actions` with `on: :in-progress` or omitted `on`) or `.decision`:

- `hook:allow` (rank 0)
- `hook:advise` (rank 1)
- `hook:nudge` (rank 2)
- `hook:inject` (rank 3)
- `hook:hold` (rank 4)
- `hook:deny` (rank 5)

Rules are evaluated in order after phase permissions. `deny` short-circuits immediately; across non-`deny` matches, the highest decision rank wins while collecting messages and injected skills.

### Hook step variables (`HookVarsSchema`)

| Variable                          | Type / Values                                                                                        | Default             | Notes                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------- |
| `.events` (`.event`)              | `session-start`, `prompt-submit`, `pre-tool`, `post-tool`, `stop`, `session-end`                     | required            | One or more lifecycle events that trigger the rule.                              |
| `.decision`                       | `allow`, `advise`, `nudge`, `inject`, `hold`, `deny`                                                 | from `action.calls` | Explicit decision if not using `hook:<decision>`.                                |
| `.phases`                         | list of phase names or step IDs                                                                      | `["*"]`             | Restricts matching to named loop phases.                                         |
| `.tools` (`.tool`)                | `read`, `edit`, `write`, `create`, `delete`, `search`, `shell`, `network`, `browser`, `mcp`, `other` | `[]`                | Canonical tool categories; empty matches all tools.                              |
| `.paths` (`.path-globs`)          | list of path globs (max `50`)                                                                        | `[]`                | Workspace-relative globs; patterns without `/` also match basenames.             |
| `.commands` (`.command-patterns`) | list of `SafeRegexPattern` strings (max `30`)                                                        | `[]`                | Case-insensitive regexes matched against shell commands.                         |
| `.dedupe`                         | `none`, `once-per-session`, `once-per-phase`, `once-per-target`                                      | `none`              | Deduplication scope (`deny` and `hold` forbid deduplication and require `none`). |
| `.skill`                          | skill slug                                                                                           | unset               | Skill catalog entry injected when the rule fires.                                |
| `.message`                        | string (max `4000` chars)                                                                            | unset               | Guidance text returned to the agent.                                             |
| `.reason`                         | string (max `1000` chars)                                                                            | unset               | Reason reported on `hold` or `deny`.                                             |
| `.stop-attempt`                   | boolean                                                                                              | `false`             | Immediately stops the worker attempt when `true`.                                |

## Organization-to-repository monotonic tightening

For assignments with a repository checkout, Kado uses the repository loop when configured, then the organization loop. The built-in OODA loop applies only to `code` runs when the organization enables it and has no custom loop. Without any applicable loop, hook rules can still apply. The `converse` and `compact` assignments receive only hooks.

When both an organization baseline (`defaultAgentLoop` or `enableOodaDefault`) and a repository `agentLoop` exist, `tightenAgainstOrgBaseline` enforces monotonic tightening so repository config can narrow authority but never widen organization controls:

- **Unbypassable required checks:** A repository loop that drops an org baseline phase carrying `mode: "required"` checks is rejected. Org `mode: "required"` checks are placed ahead of repository checks in the merged phase (`tightenAgainstOrgBaseline`).
- **Cycle ceiling:** `maxCycles` is clamped to `min(repoLoop.maxCycles, orgBaseline.maxCycles)`.
- **Permission ceilings:** `tightenPermissions` clamps every repository phase against the matching org phase, or against the strictest non-milestone org phase permissions when the repository defines a custom phase. `writes`, `shell`, and `network` take the stricter mode; `writableGlobs` and `allowedShellPatterns` are intersected (failing closed to `"deny"` when disjoint); `disallowedTools` and `requireEvidence` are unioned.
- **Per-phase overrides and hooks:** Repository `phaseOverrides` are tightened via `tightenPermissions`. Organization `defaultHookWorkflows` are always prepended ahead of repository `hookWorkflows`, and organization skill definitions take precedence over repository skills so repository config cannot override organization skills.

## CLI commands

Check [your CLI version](cli.md#check-your-version) and run `kado workflows check --help` to confirm these flags are available. Use one GFL diagram or JSON blueprint per file. Validation runs locally and does not change organization settings.

```bash
kado workflows check --file loop.gfl --kind loop
kado workflows check --file hooks.gfl --kind hooks
kado workflows check --file delivery.gfl --kind delivery
```

Operators can configure organization defaults and repository overrides. Replace `acme` and `acme/example` with the organization and repository. Repeat `--hook-workflow` once per file.

```bash
kado org set acme --agent-loop loop.gfl --hook-workflow hooks.gfl
kado repo set acme/example --agent-loop repo-loop.gfl --hook-workflow repo-hooks.gfl --hook-workflow extra-hooks.gfl
```

To remove custom loops and hooks, use the matching command below. Clearing a repository override leaves organization policy in place. Set `--ooda-default off` separately if you also need to disable the built-in fallback.

```bash
kado repo set acme/example --clear-agent-loop --clear-hook-workflows
kado org set acme --clear-agent-loop --clear-hook-workflows
```

`kado repo set` fetches existing `RepositorySettings` first, validates and merges updates immutably without discarding existing fields, and fails closed if contradictory set and clear flags are passed together.
