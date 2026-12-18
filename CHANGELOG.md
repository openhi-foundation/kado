# Changelog

All notable changes to Kado are listed here, newest first. Kado follows [semantic versioning](https://semver.org).
Changes land under "Unreleased" as they are synced; a release renames that heading to its version and date
(`## [X.Y.Z] - YYYY-MM-DD`) and opens a new empty one. The GitHub Release for a version uses its section as the notes.

## [Unreleased]

- - Added native Windows CLI support (install, update, foreground worker) and host platform adapters (macOS, Linux, Windows PowerShell, WSL)
- - Overhauled guided worker onboarding UX, setup checks, and built-in CLI guides
- - Added organization skill library support with per-harness materialization and guardrails
- - Extracted cloud-portable coordinator substrate, adapter interfaces, and pure-Zod protocol contracts
- - Hardened session fencing, replay/concurrency safety, concurrent chat turn persistence, and transient connection-reset retries
- - Refreshed work factory documentation and onboarding guides

## [0.2.1] - 2026-12-08

Initial public open-source release of Kado under the MIT license (with signed CLI binaries at `dist.openhi.org/kado/` and public GHCR container images).

### Added

- **Coordinator & worker architecture:** Serverless AWS coordinator (API Gateway, Lambda, SQS, DynamoDB, S3, Secrets Manager) paired with leased workers on AWS Fargate, VMs, or macOS/Linux laptops (`kado local up` for local DynamoDB testing without AWS).
- **Coding agent adapters:** Support for **Claude Code**, **Codex**, and **OpenCode** across Anthropic, AWS Bedrock, OpenAI, OpenRouter, and local model servers (Ollama, LM Studio, vLLM).
- **GitHub, Slack, and `kado chat`:** Picks up cards from GitHub Projects ready columns, chats in Slack threads, runs scheduled board check-ins, and provides terminal chat via `kado chat` (`--continue`, `--yes`, `--json`).
- **Defense-in-depth sandbox & security:** Separate OS users (`node`, `agent`, `browser`), isolated `qa-secrets.env` behind a worker-owned filtering MCP bridge, local model proxy (no raw API keys in the agent environment), three-layer tool guard, decoy credentials, outbound secret scanner, and Squid/Route 53 egress allowlists.
- **Documents, images, and Figma:** Reads attached PDFs, Word docs, spreadsheets, CSVs, Markdown, HTML, screenshots, and Figma links; generates design visuals with Amazon Nova Canvas and writes approved frames back to Figma.
- **Workflows, roles, and development approaches:** Customizable roles, editable `software-delivery` GraphFlow (GFL) workflow with native GFL text parsing via `@graphlabshq/gfl`, built-in `goal-driven` development approach, and pluggable organization memory (built-in DynamoDB or external ContextNest / Open Memory Protocol providers).
- **CLI & self-hosting:** Standalone macOS/Linux CLI installer (`dist.openhi.org/kado/install.sh`), AWS CDK deployment stacks (`kado-data`, `kado-app`, `kado-worker`), and GHCR container images (`kado-worker`, `kado-egress`).
