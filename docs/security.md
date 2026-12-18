# Security

How Kado defends against prompt injection and secret leaks, and where the boundaries are. To report a vulnerability, see [SECURITY.md](https://github.com/openhi-foundation/kado/blob/main/SECURITY.md).

## Threat model

An instruction hidden in a vendor PDF, a spreadsheet, a chat thread, a web page, or a pull request can try to redirect an agent. Kado assumes an agent may follow that instruction. The worker and coordinator enforce limits outside the agent, including which tools it can use and what it can send back.

- Only organization members can start runs.
- Controls never rely on the model's judgment alone.
- Kado trusts the installation operator and the infrastructure running the deployment.

## Core protections

### 1. Isolated agent & browser sandboxes

- **Separate OS users:** The worker runs as `node`, the agent runs as unprivileged `agent`, and the QA browser (Playwright MCP + Chromium) runs as a separate `browser` user with zero sudo permissions.
- **Allowlisted environment:** Agents receive only safe toolchain env vars. AWS credentials, Kado tokens, and model API keys never enter the agent environment.
- **Model proxy:** Agents talk to a localhost proxy with a placeholder key. The proxy injects real model credentials, restricts models to the run's grant, and blocks requests for provider-side web search, remote MCP, or code execution. [Products](products.md) can also configure the proxy to check the upstream hostname before adding credentials.
- **Read-only GitHub access:** For GitHub tasks, the `gh` wrapper uses a short-lived read-only token. Workers upload git bundles. The coordinator opens PRs through the GitHub App and never force-pushes.
- **Clean workspace:** The worker resets the agent’s home directory and stops leftover processes between runs. Tasks that need a repository get an isolated checkout.
- **Isolated QA secrets:** `qa-secrets.env` lives in a worker-owned directory readable only by the `browser` user (never by `agent`), fronted by a worker-owned filtering MCP bridge that blocks `browser_run_code`, `browser_install`, disallowed origins, and sensitive file uploads. If a run requires a login lookup and the coordinator cannot supply a response, the worker stops with `SetupFailed`. Check coordinator connectivity and the organization’s QA login settings before retrying.

### 2. Cloud credential boundary

The agent cannot read `/home/node`, `/proc/<worker>/environ`, or `AWS_*` credential/metadata vars (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_CONTAINER_*`, `AWS_BEARER_TOKEN_*`) / `ECS_*` / `GOOGLE_*` / `CLOUDSDK_AUTH_*` env vars (verified on every PR by the `Credential boundary` CI job). At startup, the worker probes cloud instance metadata (`169.254.169.254`, `fd00:ec2::254`) as the `agent` user and refuses to start if anything answers.

Gemini on Vertex AI goes through the worker's model proxy: it mints the access token from the worker's own Google identity (Workload Identity) and adds it to each upstream call. The agent's `google-vertex` provider holds only the placeholder key `kado-model-proxy`, and the proxy refuses a request that carries any other token or names a model the run wasn't granted.

| Deployment | Instance metadata (`169.254.169.254`) | Task credentials (`169.254.170.2`) |
| --- | --- | --- |
| OpenHI Cloud & self-hosted ECS Fargate | Not reachable | Only answers at the secret relative URI, unreachable by `agent`. |
| GKE (Workload Identity) | Block for `agent` via UID-scoped rule (e.g. `iptables -m owner --uid-owner agent`) or separate network namespace while keeping it reachable to `node` for Workload Identity (worker manifests not yet in `infra/gcp/`). | None |
| Laptop (Docker / OrbStack) | None | None |
| Self-hosted EC2 host | Require IMDSv2 with hop limit `1`. | None (unless running ECS) |
| Other cloud VMs | Block via host firewall (`iptables -I DOCKER-USER -d 169.254.169.254 -j DROP`). | None |

### 3. Three-layer guard & outbound scan

1. **Deterministic rules:** Enforces task scope (repo, org, channel, QA origins), run kind (review/QA runs cannot edit files), volume limits (e.g., max 5 comments / 10 issues per run), and blocks sensitive paths, `git push`, and package publishing.
2. **Reviewer model:** Unusual actions that cross task boundaries go to a fast router model (`kado:routerModel`) for an allow/deny/ask check.
3. **Human approval:** Held actions pause and ask in GitHub or Slack with Allow/Deny; only a signed-in member with write access can approve.
4. **Outbound scan:** Every comment, PR description, commit, and Slack reply is scanned for QA secrets, common token patterns, private keys, and large encoded blobs before posting.

### 4. Egress proxy & DNS allowlist

The [AWS worker stack](self-hosting.md) pairs a Squid proxy with Route 53 DNS Firewall in `proxy` mode. AWS services use VPC endpoints scoped to your account.

- Add extra hosts with `kado org egress add <org> <host>`.
- The CDK default is `enforce: false`. This explicitly allows and logs off-list traffic. Review `OFFLIST` entries, add required hosts, then set `enforce: true` in `kado:egress` and redeploy to block off-list traffic.
- If you run containers directly, the Squid entrypoint and the cloud worker with a configured proxy enforce the allowlist by default. Only an explicit `KADO_EGRESS_ENFORCE=0` switches them to logging mode.
- Optional `firewall` mode uses AWS Network Firewall for transparent filtering. Laptop workers run a local Squid sidecar.

### 5. Decoy credentials

Guarded runs receive synthetic decoy tokens (`KADO_WORKER_TOKEN`, `githubToken`, and decoy QA logins). If a decoy appears in any command, URL, or outbound post, Kado stops the run immediately and fires a CloudWatch alarm.

### 6. Things Kado never does without a person

- Merge or approve a pull request, or force-push.
- Act on requests from non-members.
- Post an action held by the guard or outbound scanner.
- Publish packages or push directly from an agent checkout.

## Known limits

- **Multi-tenant allowed hosts:** Allowed registries and GitHub serve many accounts; TLS-encrypted exfiltration with an attacker's own credentials cannot be distinguished from normal traffic.
- **Firewall mode SNI:** Transparent firewall mode filters by TLS SNI and HTTP `Host`; proxy mode avoids spoofed-IP bypasses.
- **Shared pool tool cache:** Cached language runtimes in a pool are shared across repos within the same org.
- **Model provider data:** Prompt contents are sent to your configured model provider under your account.
- **Unreviewed merges:** Protect your default branch so every Kado PR requires human review.

## Monitoring & telemetry

The worker logs `kado.guard` events with details such as the rule, tool, and decision. On AWS, look for CloudWatch alarms under `Kado/<installation>/Security`. **Kado sends no telemetry to OpenHI.**
