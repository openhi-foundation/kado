# Agent Instructions

Before planning or editing code in this repository, read the canonical Goal-Driven Development (GDD) files at the repo root:

1. **[GOAL.md](GOAL.md)** — Product vision, deliverables, and key measure.
2. **[DESIGN.md](DESIGN.md)** — Project-wide architectural invariants every change must uphold.
3. **[CONTEXT.md](CONTEXT.md)** — Ecosystem, multi-cloud platform, and compliance context.
4. **[CONTRIBUTING.md](CONTRIBUTING.md)** — Dev setup, Projen rules, and the required check gate (`bun run fmt:check`, `bun run build:all`, `bun run lint`).

Every change must align with `GOAL.md` and uphold all invariants in `DESIGN.md`. Never edit Projen-generated files by hand; update `.projenrc.ts` and run `bunx projen`.

## Git activity and stacked pull requests

Before every git or pull request mutation, check live git and GitHub PR activity to avoid duplicated work, stale reviews, clobbered commits, and redundant CI runs:

1. Before pushing: fetch and pull the latest base and tracked branch (`git fetch origin`, `git pull --rebase`) and check live PR activity.
2. Before opening a pull request: inspect open and recently merged PRs and their touched files (`gh pr list --state all --limit 30`).
3. Before posting a review: re-check the live `headRefOid`, commits, reviews, and comments.
4. Before pushing fixes to a review: re-check PR activity to confirm no newer review, comment, commit, or sibling merge landed.
5. Before merging: re-check live PR state, concurrent `main` merges, and `headRefOid`, and pass `--match-head-commit <sha>`.

For dependent chains of pull requests, use GitHub native stacked PRs (`gh stack`) instead of ad-hoc manual branch chains to reduce CI/CD spend and avoid manual retargeting. See `CONTRIBUTING.md`.
