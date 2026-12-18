# Self-hosting Kado

Deploy Kado in your own AWS account, connect your GitHub organization (plus optional Slack and ContextNest), and attach workers.

> **Already have an installation?** Use the [CLI](cli.md) to chat with your team's Kado or [connect a local worker](install.md). Only the operator needs to deploy the coordinator.

## Prerequisites

- **AWS account & CLI profile** with permissions to deploy IAM, Lambda, API Gateway, SQS, DynamoDB, S3, Secrets Manager, CloudFront, ECS, and Route 53.
- **Model access:** Enable Amazon Bedrock models in your deploy region (`us.anthropic.claude-haiku-5-5` for routing, `us.anthropic.claude-sonnet-5-5` / `us.anthropic.claude-opus-5-5` for cloud workers, `amazon.nova-canvas-v1:0` for image generation, and optionally `amazon.ergo-1.0`), or store an Anthropic/OpenAI key for workers with `kado cloud credentials`.
- **GitHub organization** to own your private Kado GitHub App.
- **Local deploy tools:** `bun` 1.4, Node 24, `git`, and Docker (for building the `arm64` worker image). Because `kado deploy` currently runs AWS CDK from `infra/cdk`, self-hosting the coordinator uses a cloned Kado repository.
- **Optional:** A Route 53 hosted zone for a custom API domain (e.g. `kado.example.com`) and a Slack workspace.

Start Docker, replace `my-profile` with your AWS profile, and bootstrap AWS CDK once for your account and region.

```bash
export AWS_PROFILE=my-profile
export AWS_REGION=us-east-1
git clone https://github.com/openhi-foundation/kado.git
cd kado
bun install && bun run build:all
(cd infra/cdk && bunx cdk bootstrap --profile "$AWS_PROFILE")
```

Run the next two commands from the repository root. The CLI locates `infra/cdk` relative to its own files, so deployment requires the CLI built in the checkout. For the remaining operator examples, replace `kado` with `bun packages/cli/lib/main.js` if you have no matching standalone CLI.

## 1. Deploy to AWS

```bash
bun packages/cli/lib/main.js init --name kado --region "$AWS_REGION" --profile "$AWS_PROFILE"
bun packages/cli/lib/main.js deploy
```

Review the CDK diff before confirming. Save the API URL printed after deployment for user sign-in.

Pass `--context kado:<key>=<value>` to customize settings (remembered on later deploys; pass `--yes` to skip the diff prompt):

| Context | Purpose | Default |
| --- | --- | --- |
| `kado:stage` | Stage presets from `infra/cdk/stages/<stage>.json` | none |
| `kado:installationName` | Stack and resource prefix | `kado` |
| `kado:domainName` | Custom API hostname (requires matching Route 53 zone) | API Gateway URL |
| `kado:artifactRetentionDays` | Retention window for uploaded git bundles | `90` |
| `kado:leaseSeconds` | Worker task lease duration in seconds | `120` |
| `kado:defaultMonthlyCapUsd` | Default monthly model spend cap per Kado org | `100` |
| `kado:apiRateLimit` | API Gateway steady-state requests per second | `20` |
| `kado:apiBurstLimit` | API Gateway burst requests | `40` |
| `kado:routerModel` | Bedrock model for guard routing decisions | `us.anthropic.claude-haiku-5-5` |
| `kado:alarmEmail` | Email subscribed to operational & security alarms | none |
| `kado:cloudWorker` | Set to `fargate` to deploy cloud worker pools | none |
| `kado:cloudWorkerBedrock` | Set to `true` to run cloud workers on Bedrock | `false` |
| `kado:cloudWorkerModel` | Bedrock model for cloud workers | `us.anthropic.claude-sonnet-5-5` |
| `kado:cloudWorkerSettings` | JSON string of extra worker settings for cloud tasks | none |
| `kado:workerImage` | Prebuilt worker image URI (skips local Docker build) | local build |
| `kado:egressImage` | Prebuilt egress proxy image URI (skips local Docker build) | local build |
| `kado:spendAlarmTokensPerHour` | Hourly token spend alarm threshold | `30000000` |
| `kado:egress` | JSON: `mode` (`proxy`, `firewall`, `open`), `enforce`, `replicas`, `azs`, `perOrg` | `{"mode":"proxy","enforce":false}` |

### Deployed stacks

- **`kado-data`:** DynamoDB table (on-demand, PITR, deletion protection), S3 artifacts bucket, and QA screenshots bucket behind CloudFront.
- **`kado-app`:** API Gateway, Lambda functions (API, ingress, dispatch, recovery), SQS queues, Secrets Manager secrets, and CloudWatch alarms.
- **`kado-worker`** (when `kado:cloudWorker=fargate`): VPC, ECS Fargate cluster, EFS, worker image, pool provisioner, Squid egress proxy, VPC endpoints, and Route 53 DNS Firewall.

Teammates with AWS access can connect to an existing deployment via `kado attach --region <region> --profile <profile> --name <name>`.

## 2. Create your Kado org

The examples use `acme` for both the Kado org ID and the GitHub organization login. Replace them with your own IDs and use your GitHub login for `--admin`.

```bash
kado org create acme --name Acme --admin your-github-login
kado org connect acme github acme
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
- **CLI sign-in and Slack linking.** Enable device flow in the GitHub App settings and run `kado github connect-oauth --client-secret-file client-secret.txt` with the App's OAuth client secret. This enables teammates to sign in with GitHub.

## 4. Connect Slack (optional)

```bash
kado slack manifest --name Kado > slack-app.json
```

Create a Slack app from `slack-app.json` at [Slack Apps](https://api.slack.com/apps). Save its `signingSecret`, `clientId`, and `clientSecret` as a JSON object in a private file outside the checkout. Replace the example workspace ID, GitHub organization, and Kado org below.

```bash
kado slack connect --secret-file "$HOME/slack-secrets.json"
kado slack allow T0123456789 --owners acme-ops --name Acme
kado org connect acme slack T0123456789
```

Open the install link printed by `kado slack connect` and authorize the app in the allowed workspace. Run `kado slack check` and confirm the workspace shows an installation date. You can also use this command to recover the install link.

## 5. Add workers

### Option A: Cloud workers (AWS Fargate)

Deploy with `--context kado:cloudWorker=fargate` and either `--context kado:cloudWorkerBedrock=true` or store an API key:

```bash
export ANTHROPIC_API_KEY=...
kado cloud credentials --from-env ANTHROPIC_API_KEY
```

Create an on-demand pool and assign your GitHub org.

```bash
kado pool create main --mode on-demand --cpu 2048 --memory 8192 --slots 3
kado pool assign acme main
kado pool list
```

*(Note: Self-built images from `kado deploy` bundle Claude Code, Codex, and OpenCode. Prebuilt public images install Claude Code on startup unless `KADO_CLAUDE_CODE_INSTALL=0` is set.)*

### Option B: Laptops or VMs

Confirm that the pool is active and assigned to the worker owner's GitHub organization. If needed, use the pool commands above. On the worker computer, [install the CLI](cli.md), replace the example URL with your API URL, and sign in.

```bash
kado login --url https://kado.example.com --profile work
kado auth status
```

Follow [Install a local worker](install.md) for your CLI version. Pass `--profile work` to `kado worker setup` so it uses this installation even if another profile is the default. The AWS profile used for deployment is separate.

## 6. Connect ContextNest (optional)

Connect a hosted [PromptOwl](https://promptowl.ai) nest (`https://nest.promptowl.ai/nests/<id>/mcp`) or a self-hosted [ContextNest](https://arxiv.org/abs/2607.02116) server (`npx @promptowl/contextnest-community`):

```bash
kado org connect <org> contextnest main --url https://nest.example.com/nests/<id>/mcp --key-stdin < nest-key.txt
kado org set <org> --memory-provider contextnest
kado org set <org> --memory-selector '#engineering'   # optional; defaults to status:published
```

This is read-only. To let Kado also publish and propose its own notes into the nest's `kado/` folder, connect it with the write capability:

```bash
kado org connect <org> contextnest main --url https://nest.example.com/nests/<id>/mcp \
  --capability memory --capability memory-write --key-stdin < nest-key.txt
```

The nest key needs the minimum of: read documents (`context_init`, `context_resolve`) and create, update, delete and publish documents under `kado/` (`context_write`, `context_delete`). Nothing else: no sharing or access grants. The coordinator alone holds the key, scans every note for secrets before writing, never modifies your people's documents, and keeps worker proposals as drafts until an operator accepts them. See [Org memory](org-memory.md#read-and-write).

## 7. Configure boards, roles, and budgets

Save this example as `board.md` and match the names to your GitHub Project. Without a workflow binding, the board uses the built-in software delivery workflow. For another kind of work, [bind your own workflow](workflows.md). See [board automation](board-automation.md) for optional policies.

```markdown
---
field: Status
columns:
  queued: Todo
  working: In progress
  review: In review
ready: [Todo]
---
Summarize the outcome and include evidence for each acceptance criterion.
```

Replace `150` with your monthly spending cap in USD and `acme/1` with the project owner and number.

```bash
kado org cap acme 150
kado roles list acme
kado board set acme/1 --file board.md
kado org spend acme
```

Check the [role definitions](roles.md) and [model settings](models.md) before queuing work. For optional execution policies, see [agent loops](agent-loops.md). Spend is priced per token kind using AWS Price List rates, reconciled hourly against AWS Cost Explorer (when enabled), and tracks the Lead role's share (default 30% of the org cap).

## Rough AWS costs (`us-east-1`)

- **Coordinator (idle):** ~$4/month (Lambda, API Gateway, SQS, DynamoDB, S3, Secrets Manager, Route 53).
- **Fargate workers:** ~$0.03/vCPU-hr + $0.004/GB-hr only while running (`--warm 0` costs $0 idle).
- **Egress controls (worker stack):** ~$9/mo per Squid task + ~$42/mo for 6 VPC endpoints in one AZ (adding `replicas: 2` provisions a Network Load Balancer; optional Network Firewall mode is ~$290/mo per AZ).
- **Models:** Standard provider token pricing, bounded by your per-org monthly cap.

## Verify your first task

1. Run `kado github check` and, if connected, `kado slack check`.
2. Confirm the pool assignment with `kado pool list` and look for a recent poll in `kado worker list` for a local worker.
3. Try [a first task](first-task.md) using a configured workflow. For the built-in software workflow, assign a small issue to Kado or add the `kado` label and move it to a ready column.
4. Check the handoff for the expected deliverable, verification evidence, and cost. For a repository change, review the pull request before merging.

## Upgrading & tearing down

- **Upgrade:** `git pull && bun install && bun run build:all && bun packages/cli/lib/main.js deploy`, then run `kado migrate status` and, if anything is pending, `kado migrate run`, then `kado github check`. `kado deploy` and `kado doctor` warn when migrations are pending.
- **Data migrations:** New releases that change how records are stored ship a versioned migration. Deployed code reads both the old and new shape, so nothing breaks while a migration is pending. `kado migrate run --dry-run` counts what would change and writes nothing; `kado migrate run [--id <id>]` does it in pages, records progress as `MIGRATION#<id>` in the table, can be repeated or resumed after an interruption, and never deletes old data. Release notes in `CHANGELOG.md` say which migrations a version adds. (`kado migrate --from <old> --to <new> --profile <profile>` is unchanged: it copies one installation into another.)
- **Tear down:** Remove pools (`kado pool remove <pool>`), delete your GitHub/Slack apps, disable DynamoDB deletion protection on the `<name>-data` table (since `kado-data` sets `deletionProtection: true`), and run `bunx cdk destroy --all --profile <profile> --context kado:installationName=<name>` (plus `--context kado:cloudWorker=fargate` if you deployed cloud workers) from `infra/cdk` (data tables, S3 buckets, and EFS are retained by default for safety).
