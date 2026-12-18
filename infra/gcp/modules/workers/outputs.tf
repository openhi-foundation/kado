output "cluster_name" {
  value = google_container_cluster.this.name
}

output "service_account_email" {
  value = google_service_account.worker.email
}

output "node_service_account_email" {
  value = google_service_account.node.email
}
