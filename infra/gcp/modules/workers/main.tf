# The isolated worker pool: a private GKE Autopilot cluster. Pods have no
# public addresses, Workload Identity is on, and the egress module decides
# what they can reach.

resource "google_service_account" "worker" {
  account_id   = "${var.name}-worker"
  display_name = "Kado worker (${var.name})"
}

# The nodes run as a service account of their own with nothing granted, so a
# pod that escapes Workload Identity finds no project access on the node.
resource "google_service_account" "node" {
  account_id   = "${var.name}-node"
  display_name = "Kado worker nodes (${var.name})"
}

resource "google_project_iam_member" "node" {
  for_each = toset([
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/artifactregistry.reader",
  ])

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.node.email}"
}

resource "google_container_cluster" "this" {
  name                = "${var.name}-workers"
  location            = var.region
  network             = var.network_id
  subnetwork          = var.subnet_id
  enable_autopilot    = true
  deletion_protection = var.deletion_protection
  resource_labels     = var.labels

  ip_allocation_policy {
    cluster_secondary_range_name  = var.pods_range_name
    services_secondary_range_name = var.services_range_name
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = length(var.authorized_cidrs) == 0
    master_ipv4_cidr_block  = var.control_plane_cidr
  }

  dynamic "master_authorized_networks_config" {
    for_each = length(var.authorized_cidrs) == 0 ? [] : [1]

    content {
      dynamic "cidr_blocks" {
        for_each = var.authorized_cidrs

        content {
          display_name = cidr_blocks.key
          cidr_block   = cidr_blocks.value
        }
      }
    }
  }

  workload_identity_config {
    workload_pool = "${var.project_id}.svc.id.goog"
  }

  cluster_autoscaling {
    auto_provisioning_defaults {
      service_account = google_service_account.node.email
      oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    }
  }

  release_channel {
    channel = "REGULAR"
  }
}

# Workload Identity: the pods' Kubernetes service account may act as the
# worker's Google service account, and nothing else may. No key is made, so
# there is nothing for the agent to read.
resource "google_service_account_iam_member" "workload_identity" {
  service_account_id = google_service_account.worker.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.namespace}/${var.kubernetes_account}]"

  depends_on = [google_container_cluster.this]
}

# Calling Vertex AI (Gemini models) as the worker's identity: predict only,
# not the rest of roles/aiplatform.user (tuning, datasets, pipelines, ...).
resource "google_project_iam_custom_role" "vertex_predict" {
  role_id     = replace("${var.name}_vertex_predict", "-", "_")
  title       = "Kado worker Vertex AI predict (${var.name})"
  description = "Call Vertex AI endpoints and nothing else."
  project     = var.project_id
  permissions = [
    "aiplatform.endpoints.predict",
    "aiplatform.endpoints.streamingPredict",
  ]
}

resource "google_project_iam_member" "vertex" {
  project = var.project_id
  role    = google_project_iam_custom_role.vertex_predict.id
  member  = "serviceAccount:${google_service_account.worker.email}"
}
