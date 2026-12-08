# Security

How Kado defends against prompt injection and secret leaks, and where the boundaries are. To report a vulnerability, see [SECURITY.md](https://github.com/openhi-foundation/kado/blob/main/SECURITY.md).

## Threat model

Coding agents read untrusted text (issues, PR comments, READMEs, dependency code, CI logs, web pages) while holding access to private repos and tools. Kado assumes an agent will eventually follow an injected instruction, so every security boundary is enforced in code outside the agent.

- Only organization members can start runs.
- Controls never rely on the model's judgment alone.
- The operator and AWS account running Kado are trusted.

## Core protections

### 1. Isolated agent & browser sandboxes

- **Separate OS users:** The worker runs as `node`, the coding agent runs as unprivileged `agent`, and the QA browser (Playwright MCP + Chromium) runs as a separate `browser` user with zero sudo permissions.
- **Allowlisted environment:** Agents receive only safe toolchain env vars. AWS credentials, Kado tokens, and model API keys never enter the agent environment.
- **Model proxy:** Agents talk to a localhost proxy with a placeholder key. The proxy injects real model credentials, restricts models to the run's grant, and strips provider-side web search, remote MCP, and code-execution fields.
- **Read-only GitHub access:** Agents only get a short-lived read-only `gh` token for the task's repos. Workers upload git bundles; the coordinator opens PRs through the GitHub App and never force-pushes.
- **Fresh home & clone per run:** Before every run, the agent's home directory is reset from a clean image snapshot, leftover processes are reaped, and each run gets its own isolated clone.
- **Isolated QA secrets:** `qa-secrets.env` lives in a worker-owned directory readable only by the `browser` user (never by `agent`), fronted by a worker-owned filtering MCP bridge that blocks `browser_run_code`, `browser_install`, disallowed origins, and sensitive file uploads.

### 2. Cloud credential boundary

The agent cannot read `/home/node`, `/proc/<worker>/environ`, or `AWS_*` / `ECS_*` env vars (verified on every PR by the `Credential boundary` CI job). At startup, the worker probes cloud instance metadata (`169.254.169.254`, `fd00:ec2::254`) as the `agent` user and refuses to start if anything answers.

| Deployment | Instance metadata (`169.254.169.254`) | Task credentials (`169.254.170.2`) |
| --- | --- | --- |
| OpenHI Cloud & self-hosted ECS Fargate | Not reachable | Only answers at the secret relative URI, unreachable by `agent`. |
| Laptop (Docker / OrbStack) | None | None |
| Self-hosted EC2 host | Require IMDSv2 with hop limit `1`. | None (unless running ECS) |
| Other cloud VMs | Block via host firewall (`iptables -I DOCKER-USER -d 169.254.169.254 -j DROP`). | None |

### 3. Three-layer guard & outbound scan

1. **Deterministic rules:** Enforces task scope (repo, org, channel, QA origins), run kind (review/QA runs cannot edit files), volume limits (e.g., max 5 comments / 10 issues per run), and blocks sensitive paths, `git push`, and package publishing.
2. **Reviewer model:** Unusual actions that cross task boundaries go to a fast router model (`kado:routerModel`) for an allow/deny/ask check.
3. **Human approval:** Held actions pause and ask in GitHub or Slack with Allow/Deny; only a signed-in member with write access can approve.
4. **Outbound scan:** Every comment, PR description, commit, and Slack reply is scanned for QA secrets, common token patterns, private keys, and large encoded blobs before posting.

### 4. Egress proxy & DNS allowlist

In `proxy` mode, Fargate workers reach the internet only through a Squid proxy (CONNECT on port 443 to allowlisted hostnames only) paired with a Route 53 DNS Firewall. AWS services use VPC endpoints scoped to your account.

- Add extra hosts with `kado org egress add <org> <host>`.
- Default mode logs off-list traffic (`enforce: false`); review `OFFLIST` logs, add needed hosts, then switch to `enforce: true`.
- Optional `firewall` mode uses AWS Network Firewall for transparent filtering. Laptop workers run a local Squid sidecar.

### 5. Decoy credentials

Guarded runs receive synthetic decoy tokens (`KADO_WORKER_TOKEN` and decoy QA logins). If a decoy appears in any command, URL, or outbound post, Kado stops the run immediately and fires a CloudWatch alarm.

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

Guard decisions log as `kado.guard` events (rule and tool only, never secret values) with CloudWatch alarms under `Kado/<installation>/Security`. **Kado sends no telemetry to OpenHI.**
