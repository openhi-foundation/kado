output "secret_ids" {
  description = "Each secret's short name mapped to its Secret Manager id."
  value       = { for k, s in google_secret_manager_secret.this : k => s.secret_id }

  depends_on = [google_secret_manager_secret_version.initial]
}
