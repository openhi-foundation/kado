# Development approaches

A **development approach** is a named set of instructions that guides how Kado plans, builds, and verifies a card. Kado ships with `goal-driven` built in, and teams are not locked into a single methodology: you can add other approaches (such as test-driven or spec-driven) in `packages/protocol/src/approaches.ts`, or turn approaches off entirely.

## Choosing an approach

- **Per organization:** Set `approach: <name>` in org settings (defaults to `goal-driven`), or `approach: none` to disable approaches.
- **Per card:** Add `Approach: <name>` on a card to pick a specific approach, or `Approach: none` to run the card without one.

## Goal-Driven Development

Working with coding agents often breaks down when you spend all day bouncing between sessions answering small questions or micromanaging how to write every line. **Goal-Driven Development** applies the same principle that works when managing engineers: give the agent **three simple things, and get out of the way**:

1. **Goals:** Work backwards from **WHAT** you are trying to achieve and **WHY** it matters. You do not need to spell out every behavior up front.
2. **Design constraints:** State the hard boundaries (for example, "must use a serverless backend" or "the frontend needs an offline mode").
3. **Context:** Give the agent the background it needs to get the work done, or connect a context framework like [ContextNest](https://arxiv.org/abs/2607.02116) or any [Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol)-compatible store.

There are many valid ways to solve a problem. Once the goals, constraints, and context are clear, Kado loops on the task until it achieves the goal, verifies the result, and hands back evidence for review.

## Writing a goal-driven card

When `goal-driven` is active, any card with a `Goal` or `Acceptance` section opts in automatically. Cards without those sections run normally.

- **Goal:** What you are trying to achieve and why it matters, in a sentence or two.
- **Context:** Useful background that isn't obvious from the repository.
- **Constraints:** Hard boundaries, what must not change, and architectural limits.
- **Acceptance:** Observable criteria anyone can verify (for example, `"Existing date specs pass unchanged"`, not `"Code is clean"`).
- **Artifact:** What comes back (a pull request, design brief, runbook, or checklist).

## What Kado does on a goal-driven card

1. **Reads the contract:** Extracts your goal, context, constraints, numbered acceptance criteria, and expected artifact.
2. **Asks only when genuinely blocked:** If a criterion is ambiguous or has two valid readings, Kado pauses and posts `Question: ...` in the thread instead of guessing.
3. **Plans when required:** If the board or card requires plan approval, Kado posts `Plan for approval:` and waits for sign-off.
4. **Builds and verifies:** Loops on the work within your constraints and checks every acceptance criterion directly.
5. **Reports with evidence:** Ends with a `Criteria` checklist (`1. met | not met | not verified - <evidence>`) plus `Unresolved decisions:` so reviewers can verify the result in seconds.

## Examples

### Code change

```markdown
Goal
Replace the in-house date helper with the standard library so we stop maintaining custom timezone logic.

Constraints
Public function signatures must stay the same.

Acceptance
- Existing date specs pass unchanged.
- No file imports the old helper.

Artifact: pull request in the app repo.
```

Kado's handoff reports concrete evidence for each line:
- `1. met - bun test specs/date.spec.ts passes (12 tests)`
- `2. met - grep confirms zero remaining imports of the old helper`

### Non-code artifact (design brief or customer handoff)

```markdown
Goal
Write a migration guide the customer can follow without support calls.

Constraints
Use only published product docs and the linked customer notes.

Acceptance
- Every step is verified against the current docs.
- Open questions for the account owner are listed clearly.

Artifact: docs/migration-guide.md plus a short cover note.
```

If customer sign-off is still pending, Kado marks that criterion `not verified`, lists it under `Unresolved decisions:`, and hands the card back to the account owner.
