# Design Constraints

Project-wide architectural invariants that every change to Kado must uphold:

1. **Domain-Agnostic Core:** Core orchestration (tasks, assignments, leases, roles, workflows, memory, guard) must never assume git, GitHub, or pull requests. Domain-specific behavior belongs in surface, board, or connector adapters and `@kado/product` extensions.
2. **Workflow-Driven Process:** Process behavior (routing, transitions, approval gates, review loops, escalations) belongs in GFL workflows and org configuration — not hardcoded heuristics in coordinator logic.
3. **Configurable Roles, Skills, and Models:** Organizations must be able to define their own roles, per-role skill libraries, model catalogs, and compute pools purely through configuration, without forking Kado.
4. **One Source of Truth per Layer:** Workflows (**GraphFlow / GFL**) own *what* happens; **Kado** owns *how* work executes; organizational memory (**ContextNest / Open Memory Protocol**) owns *why* decisions were made. Copies stay read-only and linked to their source.
5. **Cloud-Portable Core:** Keep cloud-specific infrastructure isolated behind clean interfaces and deployment stacks so Kado runs cleanly on AWS, GCP, VMs, and laptops.
6. **Fail-Closed Security & Boundaries:**
   - Agents run in isolated, unprivileged sandboxes and never hold raw API keys, cloud credentials, or surface tokens.
   - Network egress and outbound content are enforced outside the agent process.
   - External inputs, API responses, and human approval triggers are validated at the boundary and fail closed on ambiguity or error.
7. **Strict Package Layering:** Shared protocol types have zero cloud or I/O dependencies; agent adapters depend only on protocol; workers execute in isolation and hand verified artifacts back to the coordinator for publishing.
8. **Clean Architecture Over Legacy Cruft:** Maintain one canonical model and vocabulary across the codebase (e.g., `swimlane`, never `lane`). Prefer clean breaks over accumulating compatibility shims unless protecting live production data during a rollout.
9. **Scannable Human-in-the-Loop UX:** Escalations, check-ins, and refusals must be concise, actionable, and readable at a glance with clear recommendations and direct links.
