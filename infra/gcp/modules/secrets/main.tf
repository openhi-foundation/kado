# One Secret Manager secret per name. Each gets a random first version so
# Cloud Run can resolve "latest" on the first apply and no secret is ever a
# guessable literal; an operator adds the real value as a new version. The
# generated value is the only one in the state.
#
# These are real, usable secrets, and random_password stores them in the
# OpenTofu state in plain text. Restrict access to the state backend, and
# rotate them (add a new secret version) after the first apply.
resource "google_secret_manager_secret" "this" {
  for_each = toset(var.secret_names)

  secret_id = "${var.name}-${each.value}"
  labels    = var.labels

  replication {
    auto {}
  }
}

resource "random_password" "initial" {
  for_each = toset(var.secret_names)

  length  = 64
  special = false
}

resource "google_secret_manager_secret_version" "initial" {
  for_each = google_secret_manager_secret.this

  secret      = each.value.id
  secret_data = random_password.initial[each.key].result

  lifecycle {
    ignore_changes = [secret_data, enabled]
  }
}

# Existing environments created this version as "placeholder"; keep the same
# object instead of destroying it and making the random value "latest".
moved {
  from = google_secret_manager_secret_version.placeholder
  to   = google_secret_manager_secret_version.initial
}
