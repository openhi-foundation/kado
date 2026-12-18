# Outside engines hand Kado a step

A workflow engine outside Kado (GraphFlow through TeamFlow, Temporal,
or any other) can hand Kado a step as a card, and read the result when the card is done. The API is part of open-source Kado.

## Connect an engine

An operator connects an engine to one Kado org and gets a token, shown once:

```
POST /v1/admin/kado-orgs/:org/engines          {"name": "example-engine"}
DELETE /v1/admin/kado-orgs/:org/engines/:id    # cuts it off at once
```

The engine sends the token as `Authorization: Bearer ket_…`. It can read and
change only the cards it created itself, in its own org: another org's card, or
another engine's card in the same org, answers `404`.

## Hand over a step

```
POST /v1/engine/cards
{
  "runId": "run-1", "stepId": "triage", "process": "intake",
  "role": "nurse", "assignees": ["sam"],
  "title": "Triage the referral",
  "inputs": {"patient": "p-1"},
  "context": [{"ref": "https://example.com/doc", "label": "referral"}]
}
```

The card's id comes from the engine, run id and step id (hashed together as a list, so `a:b` + `c` and `a` + `b:c` differ), so a retry or a duplicate
delivery returns the card already there (`"duplicate": true`) and never makes
a second one. A duplicate delivery must repeat the first exactly: a different
process, role, title, description, assignees, inputs or context is a `409`
(object key order doesn't matter). Later `assign` and `resume` changes don't
affect this check.

**Limits.** A context `ref` is an `https` URL or a Kado id (letters, digits,
`_`, `.`, `-`, `/`, no scheme); any other scheme, including `http`, is a `400`.
`inputs`, `output`, resume `inputs` and `context` may each be at most 64 KiB
serialized; more is a `400`.

Every answer carries `origin` (engine, process, run, step), `waitingOn` (the
assignees, else the role), the `result` once there is one, and the card as an
OHIR `Task` (`task`). Kado-only fields are extensions on the Task.

| Call                                 | What it does                                                               |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `GET /v1/engine/cards/:card`         | Read the card and its result.                                              |
| `GET /v1/engine/events`              | Read the org's OCEL event log (paged via `x-next-cursor`).                 |
| `POST /v1/engine/cards/:card/assign` | Change `role` or `assignees`.                                              |
| `POST /v1/engine/cards/:card/resume` | Add `inputs` and `context` to a card that paused, and put it back to work. |

## The result

When the card's work is decided, Kado records a boundary outcome:

```
POST /v1/admin/kado-orgs/:org/engine-cards/:card/outcome
{"outcome": "done", "output": {"ok": true}, "by": "sam"}
```

`outcome` is `done`, `approved`, `rejected`, `fail`, or an escalation: `pause`,
`approve` (needs approval) or `route`. An escalation puts the card on hold with
`result.escalation` set, for the engine to act on, then `resume`. The result
has a stable `eventId`, so an engine can append it to its event log and replay
it. Deciding a card again with the same outcome returns the same result;
a different one is a `409`.

The engine reads results by polling `GET /v1/engine/cards/:card`.
