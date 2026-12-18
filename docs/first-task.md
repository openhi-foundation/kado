# Your first task

A vendor is asking for a higher price next year. Your controller needs to know how much changed, which policy applies, and what is missing before deciding. Give Kado the comparison and keep the decision with the controller.

Try the fictional example in chat first. If your team has a renewal workflow, you can also run the full review on a test board.

## 1. Try a comparison in chat

Ask in a connected Slack thread or [install the CLI](cli.md) and sign in. You can use [chat](chat.md) without running a worker on your computer. For a self-hosted installation, follow the [profile instructions](chat.md#more-than-one-installation) when signing in.

```bash
kado login
kado chat 'Compare a $10,000 annual contract with a $10,800 quote. Our review threshold is 5%. Show the math. Only draft a reply.'
```

Look for an $800 increase, or 8%. If you have more than one organization, specify yours with `--org`.

## 2. Write the card

For the board exercise, ask your operator for a test board configured to produce a document and pause for review. The `finance-ops` [role](roles.md) and renewal [workflow](workflows.md) are custom. A fresh installation defaults to software delivery. If you only have chat, paste the sample into your conversation and ask for a draft, then skip to step 4.

Create a card called **Review the Acme renewal**. Copy the text below into the description. The [goal and acceptance criteria](goal-driven.md) tell the worker how to check its answer.

```markdown
Goal
Prepare a one-page renewal packet for the controller.

Context
- Agreement A, page 1. Acme, 12 months, $10,000. Owner is Sam.
- Quote B, row 1. Renewal on March 1 for 12 months at $10,800.
- Policy C, section 3. Flag increases above 5% for controller review.
  A current insurance certificate is required before signing.

Constraints
Use only these records. Leave payment, vendor contact and signing to us.

Acceptance
1. Cite both prices and show the dollar and percentage change.
2. Apply the policy and identify missing evidence.
3. Name the decision owner and list any outstanding questions.

Artifact
A renewal summary and a checklist for the controller.
```

For a real review, supply the [source documents](images.md) in the location your workflow reads. Keep sensitive records within the access rules your team has approved.

## 3. Start the review

On a board that starts work when a card enters **Ready**, confirm the renewal workflow is selected, then move the card. The workflow assigns the preparation step to Finance Operations and the decision step to a person. If Kado asks a question, reply in the same thread.

If the card stays put, check the [board's ready columns and capacity](board-automation.md) with your operator. A role definition alone cannot start a workflow.

## 4. Check the handoff

Compare the packet with these expected findings.

| Check | Evidence to look for |
| --- | --- |
| Renewal terms | March 1, same 12-month term. Agreement A, page 1 and Quote B, row 1. |
| Price change | $10,800 − $10,000 = $800. Dividing $800 by $10,000 gives **8%**. |
| Policy | 8% exceeds the 5% threshold in Policy C, section 3. Send to the controller. |
| Missing evidence | No current insurance certificate was supplied. Sam owns the agreement. The controller decides whether to proceed. |

A packet that says the certificate is current has invented evidence. Ask for a correction in the review thread.

> Please mark the insurance certificate as missing and list it as a condition before signing. Keep the price comparison.

## 5. Decide what happens next

On the board, use the choices offered by your workflow to request changes or accept the corrected packet. On a connected GitHub card, a workflow offering a `revise` choice accepts a reply like `@kado revise: Flag the missing certificate`. Other workflows can use different labels.

Approving this draft records the review decision. The controller still needs the missing evidence before signing. Try adapting the [card template](goal-driven.md) to a customer handoff or a research brief.
