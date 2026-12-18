output "coordinator_url" {
  description = "Where the coordinator answers."
  value       = module.coordinator.url
}

output "state_database" {
  description = "The Firestore database holding the coordinator's state."
  value       = module.state.database_name
}

output "artifact_bucket" {
  description = "The bucket holding artifacts."
  value       = module.artifacts.bucket_name
}

output "secret_ids" {
  description = "The secrets to fill in, by name."
  value       = module.secrets.secret_ids
}

output "worker_cluster" {
  description = "The cluster the isolated workers run on."
  value       = module.workers.cluster_name
}

output "worker_service_account" {
  description = "The workers' Google service account, reached through Workload Identity (no key exists)."
  value       = module.workers.service_account_email
}

output "egress_ip" {
  description = "The one address outbound traffic leaves from, to allowlist elsewhere."
  value       = module.egress.egress_ip
}
