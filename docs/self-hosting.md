# Self-hosting Kado

Deploy Kado in your own AWS account, connect your GitHub organization (plus optional Slack and ContextNest), and attach workers.

> **Looking to attach a local worker or use `kado chat` only?** You do not need AWS CDK or a git checkout. Install the standalone CLI binary from `https://dist.openhi.org/kado/install.sh` and follow the [Install Guide](install.md).

## Prerequisites

- **AWS account & CLI profile** with permissions to deploy IAM, Lambda, API Gateway, SQS, DynamoDB, S3, Secrets Manager, CloudFront, ECS, and Route 53.
- **Model access:** Enable Amazon Bedrock Claude models in your deploy region (`us.anthropic.claude-haiku-5-5` for routing, `us.anthropic.claude-sonnet-5-5` for cloud workers), or store an Anthropic/OpenAI key for workers with `kado cloud credentials`.
- **GitHub organization** to own your private Kado GitHub App.
- **Local deploy tools:** `bun` 1.4, Node 24, `git`, and Docker (for building the `arm64` worker image). Because `kado deploy` currently runs AWS CDK from `infra/cdk`, self-hosting the coordinator uses a cloned Kado repository.
- **Optional:** A Route 53 hosted zone for a custom API domain (e.g. `kado.example.com`) and a Slack workspace.

Clone the repository, install dependencies, and bootstrap AWS CDK once for your account and region:

```bash
git clone https://github.com/openhi-foundation/kado.git
cd kado
bun install && bun run build:all
cd infra/cdk && bunx cdk bootstrap --profile <profile> && cd ../..
```

*(Install the `kado` CLI via `curl -fsSL https://dist.openhi.org/kado/install.sh | sh` for day-to-day commands, or run `bun packages/cli/lib/main.js` from the checkout for `kado deploy`.)*

## 1. Deploy to AWS

```bash
kado init --name kado --region us-east-1 --profile <profile>
kado deploy
```

Pass `--context kado:<key>=<value>` to customize settings (remembered on later deploys; pass `--yes` to skip the diff prompt):

| Context | Purpose | Default |
| --- | --- | --- |
| `kado:domainName` | Custom API hostname (requires matching Route 53 zone) | API Gateway URL |
| `kado:cloudWorker` | Set to `fargate` to deploy cloud worker pools | none |
| `kado:cloudWorkerBedrock` | Set to `true` to run cloud workers on Bedrock | off |
| `kado:cloudWorkerModel` | Bedrock model for cloud workers | `us.anthropic.claude-sonnet-5-5` |
| `kado:egress` | JSON: `mode` (`proxy`, `firewall`, `open`), `enforce`, `replicas`, `azs` | `{"mode":"proxy","enforce":false}` |
| `kado:alarmEmail` | Email subscribed to operational & security alarms | none |
| `kado:defaultMonthlyCapUsd` | Default monthly model spend cap per Kado org | `100` |
| `kado:artifactRetentionDays` | Retention window for uploaded git bundles | `90` |

### Deployed stacks

- **`kado-data`:** DynamoDB table (on-demand, PITR, deletion protection), S3 artifacts bucket, and QA screenshots bucket behind CloudFront.
- **`kado-app`:** API Gateway, Lambda functions (API, ingress, dispatch, recovery), SQS queues, Secrets Manager secrets, and CloudWatch alarms.
- **`kado-worker`** (when `kado:cloudWorker=fargate`): VPC, ECS Fargate cluster, EFS, worker image, pool provisioner, Squid egress proxy, VPC endpoints, and Route 53 DNS Firewall.

Teammates with AWS access can connect to an existing deployment via `kado attach --region <region> --profile <profile> --name <name>`.

## 2. Create your Kado org

```bash
kado org create acme --name Acme --admin <your-github-login>
kado org connect acme github <github-org>
```

## 3. Connect your GitHub App

1. Generate the App manifest:
   ```bash
   kado github manifest --name Kado > github-app.json
   ```
2. Create a **private** GitHub App under your **organization** (Settings → Developer settings → GitHub Apps) using the URLs, permissions, and events from `github-app.json`.
3. Generate a private key (`.pem`), note the numeric App ID, and install the App on your target repositories.
4. Connect and verify:
   ```bash
   kado connect github --app-id <id> --private-key key.pem --account <assignee-login> --owner <github-org>
   kado github check
   ```

- **Assigning issues:** Invite a free, tokenless GitHub user to your org and pass its login as `--account`, or start work by adding the `kado` label to issues.
- **Optional OAuth:** Run `kado github connect-oauth --client-secret-file client-secret.txt` so teammates can run `kado login --url <ApiUrl>` or link Slack to GitHub.

## 4. Connect Slack (optional)

```bash
kado slack manifest --name Kado > slack-app.json
```

Create a Slack app from `slack-app.json` at `api.slack.com/apps`, save `{ "signingSecret": "...", "clientId": "...", "clientSecret": "..." }` to `slack-secrets.json`, and connect:

```bash
kado slack connect --secret-file slack-secrets.json
kado slack allow <team-id> --owners <github-org> --name Acme
kado org connect acme slack <team-id>
kado slack check
```

## 5. Add workers

### Option A: Cloud workers (AWS Fargate)

Deploy with `--context kado:cloudWorker=fargate` and either `--context kado:cloudWorkerBedrock=true` or store an API key:

```bash
export ANTHROPIC_API_KEY=...
kado cloud credentials --from-env ANTHROPIC_API_KEY
```

Create an on-demand pool and assign your GitHub org:

```bash
kado pool create main --mode on-demand --cpu 2048 --memory 8192 --slots 3
kado pool assign <github-org> main
kado pool list
```

*(Note: Self-built images from `kado deploy` bundle Claude Code, Codex, and OpenCode. Prebuilt public images install Claude Code on startup unless `KADO_CLAUDE_CODE_INSTALL=0` is set.)*

### Option B: Laptops or VMs

```bash
curl -fsSL https://dist.openhi.org/kado/install.sh | sh
kado auth login --url <ApiUrl>
kado worker setup
```

See [Install a local worker](install.md) for details.

## 6. Connect ContextNest (optional)

Connect a hosted [PromptOwl](https://promptowl.ai) nest (`https://nest.promptowl.ai/nests/<id>/mcp`) or a self-hosted [ContextNest](https://arxiv.org/abs/2607.02116) server (`npx @promptowl/contextnest-community`):

```bash
kado org connect <org> contextnest main --url https://nest.example.com/nests/<id>/mcp --key-stdin < nest-key.txt
kado org set <org> --memory-provider contextnest
kado org set <org> --memory-selector '#engineering'   # optional; defaults to status:published
```

## 7. Configure boards, roles, and budgets

Configure a GitHub Project board with frontmatter column mappings and prompt notes:

```markdown
---
field: Status
columns:
  queued: Todo
  working: In progress
  review: In review
ready: [Todo]
---
Run `bun run build:all` before opening a pull request.
```

```bash
kado board set <github-org>/<project-number> --file board.md
kado roles list <org>
kado org cap <org> 150
kado org spend
```

Spend is priced per token kind using AWS Price List rates, reconciled hourly against AWS Cost Explorer (when enabled), and tracks the Lead role's share (default 30% of the org cap).

## Rough AWS costs (`us-east-1`)

- **Coordinator (idle):** ~$4/month (Lambda, API Gateway, SQS, DynamoDB, S3, Secrets Manager, Route 53).
- **Fargate workers:** ~$0.03/vCPU-hr + $0.004/GB-hr only while running (`--warm 0` costs $0 idle).
- **Egress controls (worker stack):** ~$9/mo per Squid task + ~$42/mo for 6 VPC endpoints in one AZ (optional Network Firewall mode is ~$290/mo per AZ).
- **Models:** Standard provider token pricing, bounded by your per-org monthly cap.

## Verify your first PR

1. Run `kado github check` (and `kado slack check` if using Slack).
2. Confirm a worker is active with `kado pool list`.
3. Create a small issue in a connected repo and assign it to Kado (or add the `kado` label).
4. Within a minute or two, a worker claims it and opens a pull request.

## Upgrading & tearing down

- **Upgrade:** `git pull && bun install && bun run build:all && kado deploy`, then run `kado github check`.
- **Tear down:** Remove pools (`kado pool remove <pool>`), delete your GitHub/Slack apps, and run `bunx cdk destroy --all --profile <profile> --context kado:installationName=<name>` from `infra/cdk` (data tables, S3 buckets, and EFS are retained by default for safety).
