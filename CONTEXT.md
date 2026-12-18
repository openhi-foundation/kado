# Context

- **Origin & License:** Built by [**OpenHI**](https://openhi.org) (a 501(c)(3) nonprofit) and released under the **MIT license**. Runs identically self-hosted or managed at-cost on OpenHI Cloud.
- **Public Mirror Boundary:** Public-safe paths sync to `openhi-foundation/kado`; internal org names, account IDs, and private endpoints must never enter public paths.
- **Ecosystem:** Operates alongside **GraphFlow / TeamFlow** (GFL workflows, swimlanes, live records, connectors) and **ContextNest / Open Memory Protocol (OMP)** (shared organizational memory with human approval).
- **Platform:** TypeScript monorepo on Bun and Projen with multi-cloud deployment support (**AWS** via CDK and **GCP** via OpenTofu / Cloud Run, plus self-hosted VMs and developer laptops).
- **Multi-Agent & Multi-Model:** Supports multiple agent runtimes (Claude Code, Codex, OpenCode) and model providers (Anthropic, OpenAI, Amazon Bedrock, Google Vertex, local models) with per-org routing and A/B evaluation.
- **Compliance Target:** Designed for regulated organizations — SOC 2 operational controls, tenant-isolated HIPAA-ready memory, and modern cryptographic standards.
