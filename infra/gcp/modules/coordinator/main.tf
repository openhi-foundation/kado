resource "google_service_account" "this" {
  account_id   = "${var.name}-coord"
  display_name = "Kado coordinator (${var.name})"
}

# Read and write the state database, and only that database.
resource "google_project_iam_member" "state" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.this.email}"

  condition {
    title       = "state-database-only"
    description = "Limit Firestore access to the state database."
    expression  = "resource.name == \"projects/${var.project_id}/databases/${var.state_database}\" || resource.name.startsWith(\"projects/${var.project_id}/databases/${var.state_database}/\")"
  }
}

# Sign per-object GCS URLs for workers as itself (IAM Credentials signBlob),
# so no key exists.
resource "google_service_account_iam_member" "sign_urls" {
  service_account_id = google_service_account.this.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.this.email}"
}

# Read the secrets. The service waits for these so the coordinator's identity
# can already read them when its first revision is created.
resource "google_secret_manager_secret_iam_member" "reader" {
  for_each = var.secret_ids

  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.this.email}"
}

resource "google_cloud_run_v2_service" "this" {
  name                = "${var.name}-coordinator"
  location            = var.region
  labels              = var.labels
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = var.deletion_protection

  depends_on = [google_secret_manager_secret_iam_member.reader]

  template {
    service_account = google_service_account.this.email

    scaling {
      min_instance_count = 0
      max_instance_count = 10
    }

    containers {
      image = var.image

      env {
        name  = "KADO_STATE_DATABASE"
        value = var.state_database
      }
      env {
        name  = "KADO_ARTIFACT_BUCKET"
        value = var.artifact_bucket
      }
      env {
        name  = "GOOGLE_CLOUD_PROJECT"
        value = var.project_id
      }

      # Each secret is mounted by reference: Cloud Run reads it as the
      # coordinator's identity, so the value is never in this configuration.
      dynamic "env" {
        for_each = var.secret_ids

        content {
          name = "KADO_SECRET_${upper(replace(env.key, "-", "_"))}"
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_service_iam_member" "public" {
  count = var.public ? 1 : 0

  name     = google_cloud_run_v2_service.this.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service_iam_member" "invoker" {
  for_each = toset(var.invokers)

  name     = google_cloud_run_v2_service.this.name
  location = var.region
  role     = "roles/run.invoker"
  member   = each.value
}
