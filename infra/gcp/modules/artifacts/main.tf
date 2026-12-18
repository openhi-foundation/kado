# Where run artifacts go: private, versioned, uniform access, encrypted by
# Google.
resource "google_storage_bucket" "this" {
  name                        = "${var.project_id}-${var.name}-artifacts"
  location                    = var.region
  labels                      = var.labels
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = !var.deletion_protection

  versioning {
    enabled = true
  }

  dynamic "lifecycle_rule" {
    for_each = var.retention_days > 0 ? [1] : []

    content {
      condition {
        age = var.retention_days
      }
      action {
        type = "Delete"
      }
    }
  }

  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 30
    }
    action {
      type = "Delete"
    }
  }
}

# Only the coordinator is a writer. Workers upload and download through
# per-object signed URLs the coordinator issues, never by bucket role.
resource "google_storage_bucket_iam_member" "writer" {
  for_each = toset(var.writers)

  bucket = google_storage_bucket.this.name
  role   = "roles/storage.objectUser"
  member = each.value
}
