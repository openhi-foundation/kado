# Roles and playbooks

A role tells Kado what work to route to a worker, which tools and model size it needs, and how to approach the task. A [workflow](workflows.md) determines when the work happens and who reviews it.

Kado ships with PM, Jr Engineer, Sr Engineer, Reviewer, QA, Architect, and Lead. Your installation can add product roles, and your organization can define its own roles. The finance specialist in the [vendor renewal walkthrough](first-task.md) is an example of a custom role.

## Write a finance role

Put the repeatable steps of the playbook in the role and the details of each renewal on its card. Save this role as `finance-ops.md`. Kado takes the role name from the filename when you check it locally. Use a lowercase letter first, followed by lowercase letters, digits, or dashes, up to 40 characters total.

```markdown
---
title: Finance Operations
description: Prepare vendor renewal packets and flag billing discrepancies for controller review.
size: medium
---

Use the supplied agreement, renewal quote, and policy.
List the renewal date, owner, current price, and proposed price.
Calculate the change in dollars and percent. Apply the policy.
Cite a page, row, or section for each claim. Flag missing evidence.
Return a draft packet and a list of questions for the controller.
Leave approval, payment, and vendor contact to the controller.
```

Run the [CLI](cli.md) check before making any changes to the organization.

```bash
kado roles check --file finance-ops.md
```

A successful check prints `ok finance-ops` followed by the role's requirements. It checks the file syntax. You still need an eligible worker, access to the inputs, and a workflow that supports the intended output.

## Share skills across the organization

Use a role for a team's responsibilities and a skill for a reusable procedure, such as checking a quote against a renewal policy. On builds with `kado org skills --help`, sign in and replace `acme` with your organization ID.

```bash
kado org skills list acme
```

Members can read the library. An organization owner can publish a skill folder containing `SKILL.md` and its supporting files with `kado org skills add acme ./renewal-check`. Review the files first. The CLI checks for secrets, symlinks, and conflicting filenames before uploading.

## Choose worker requirements

| Field | How Kado uses it |
| --- | --- |
| `description` | Required. The router reads this one-line summary to select a role. |
| `size` | Required. Requested work size, from `tiny`, `small`, `medium`, `large`, or `huge`. See [model sizes](models.md) or run `kado guide sizes` on builds with terminal guides. |
| `title` | Display name. Defaults to a title derived from the name or the built-in role's title. |
| `needs` | Required tooling, such as `browser`. Omit for a worker with no extra tooling. The special value `none` selects work handled by the coordinator without a worker. |
| `agents` | Allowed runtimes. [Model settings](models.md) determine which eligible model Kado tries first. Omit to allow any eligible runtime. |
| `prefer`, `cost` | `prefer: free` gives free models a head start. `cost: free` or `cost: paid` restricts eligibility. |
| `image` | A worker image with specialized tooling, where the pool allows it. |

Kado uses the first 8,000 characters of the trimmed Markdown body as instructions. A longer body can pass the check and still be truncated. The entire file, including frontmatter, must fit within 20,000 characters.

## How Kado checks permissions

Role files accept three optional flags set to `true` or `false`. **Changing these flags in a custom role file does not grant or revoke access.** The current coordinator checks the run's role name and organization settings.

| Flag | What the coordinator checks |
| --- | --- |
| `canWriteMemory` | The built-in `pm` and `lead` definitions set this flag. Only runs under those names can publish statements from `Note:` lines after Kado verifies the author and text against a linked GitHub source. Other roles can [propose notes for review](org-memory.md). |
| `canGenerateImages` | The `designer` role qualifies by name. Other runs qualify through an organization’s [image settings](images.md) for roles or issue labels. |
| `canWriteFigma` | The run must use the `designer` role and the organization must authorize the destination in its [Figma connection](figma-write.md). |

Enforce permissions through [security controls](security.md) and configure human approval in the workflow. Writing “controller review” in a role description alone creates no approval gate.

## Register the role

These commands require operator access. Replace `acme` with your organization. Check existing roles first because setting the same name replaces the current definition, including a built-in role.

```bash
kado roles list acme
```

When the name is available, register the role and inspect the saved instructions.

```bash
kado roles set acme finance-ops --file finance-ops.md
kado roles show acme finance-ops
```

Before using the role on real work, test a sample packet with synthetic records. Check that the worker flags missing evidence and that a human receives the draft for review. See [board automation](board-automation.md) for how work enters the queue and [workflows](workflows.md) for provider requirements and decision steps.
