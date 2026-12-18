# Kado on GCP (OpenTofu)

A peer to `infra/cdk`: runs the coordinator and isolated workers on GCP. Every
org, project, region and name comes from a variable (`variables.tf`); nothing
is hardcoded.

| Module | What it makes |
| --- | --- |
| `modules/coordinator` | Cloud Run service and its service account (Firestore user, secret reader) |
| `modules/state` | Firestore (native) database with point-in-time recovery |
| `modules/secrets` | Secret Manager secrets with a `random_password` first version |
| `modules/artifacts` | Private, versioned GCS bucket |
| `modules/workers` | Private GKE Autopilot cluster, the worker service account and its Workload Identity binding, with a custom role that may only call Vertex AI endpoints (`predict`, `streamingPredict`) |
| `modules/network` | VPC and the workers' subnet |
| `modules/egress` | The egress boundary: workers' firewall denies outbound traffic except Google APIs (`restricted.googleapis.com`), the egress subnet and the control plane; Cloud NAT serves only the egress subnet, from one static IP |

No service account key is created anywhere. Pods reach Google APIs, Vertex AI
included, as the worker service account through Workload Identity: run them in
namespace `worker_namespace` as Kubernetes service account
`worker_service_account_name`, annotated with the `worker_service_account`
output.

## Use

```bash
cp example.tfvars dev.tfvars   # edit; *.tfvars is git-ignored
tofu init -backend-config="bucket=<your state bucket>"
tofu plan -var-file=dev.tfvars
```

Fill each secret in `secret_ids` with `gcloud secrets versions add`. The
coordinator reads them as `KADO_SECRET_<NAME>` and refuses to start if one
is `replace-me`. Workers have no role on the artifact bucket; the coordinator
issues per-object V4 signed URLs for their uploads and downloads.

The `random_password` first versions are real, usable secrets held in plain
text in the OpenTofu state. Keep the state backend access-restricted, and
rotate each secret with a new version after the first apply.

Existing environments keep their `replace-me` version as the latest one, because
of the `moved` block and `ignore_changes`. Add a real version with
`gcloud secrets versions add` before the new coordinator will start.

CI (`infra-gcp` workflow) runs `tofu fmt`, `validate` and `plan` with a local
backend and no credentials.

Not in this stack yet: running the Squid proxy (`infra/egress`) in the egress
subnet, and the Kubernetes manifests for the workers.

## Firestore IAM condition

The `roles/datastore.user` binding is limited by a condition on
`resource.name` equal to, or under, `projects/<project>/databases/<state_database>`.
That resource-name format has not been confirmed against Google's IAM
Conditions documentation for Datastore/Firestore or a live database. Check it
on the first real apply (first-apply runbook: after `tofu apply`, start the
coordinator and confirm it can read and write the state database); if the coordinator is denied, adjust the expression in
`modules/coordinator/main.tf`.
