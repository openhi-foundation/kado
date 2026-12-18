# The egress boundary. Workers sit in a subnet with no NAT, so nothing they
# start reaches the internet directly. Firewall rules deny all outbound traffic
# from the worker nodes (matched by their service account) except:
#   - Google APIs, through restricted.googleapis.com (Vertex AI, Storage,
#     Secret Manager), and
#   - the egress subnet, where the proxy (infra/egress) runs and is the only
#     thing NATed out, from one static address.

resource "google_compute_address" "egress" {
  name   = "${var.name}-egress"
  region = var.region
}

resource "google_compute_router" "this" {
  name    = "${var.name}-egress"
  region  = var.region
  network = var.network_id
}

resource "google_compute_subnetwork" "egress" {
  name                     = "${var.name}-egress"
  region                   = var.region
  network                  = var.network_id
  ip_cidr_range            = var.egress_cidr
  private_ip_google_access = true

  log_config {
    aggregation_interval = "INTERVAL_5_MIN"
    flow_sampling        = 1.0
    metadata             = "INCLUDE_ALL_METADATA"
  }
}

# NAT for the egress subnet only.
resource "google_compute_router_nat" "this" {
  name                               = "${var.name}-egress"
  region                             = var.region
  router                             = google_compute_router.this.name
  nat_ip_allocate_option             = "MANUAL_ONLY"
  nat_ips                            = [google_compute_address.egress.self_link]
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"

  subnetwork {
    name                    = google_compute_subnetwork.egress.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }

  log_config {
    enable = true
    filter = "ALL"
  }
}

# Google APIs resolve to restricted.googleapis.com, which only serves
# services that honour VPC Service Controls.
resource "google_dns_managed_zone" "googleapis" {
  name       = "${var.name}-googleapis"
  dns_name   = "googleapis.com."
  visibility = "private"

  private_visibility_config {
    networks {
      network_url = var.network_id
    }
  }
}

resource "google_dns_record_set" "restricted_a" {
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "restricted.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.4", "199.36.153.5", "199.36.153.6", "199.36.153.7"]
}

resource "google_dns_record_set" "wildcard" {
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "*.googleapis.com."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["restricted.googleapis.com."]
}

# pkg.dev (Artifact Registry and Container Registry) resolves to the restricted
# VIP too, so nodes can pull images without a route to the internet.
resource "google_dns_managed_zone" "pkg_dev" {
  name       = "${var.name}-pkg-dev"
  dns_name   = "pkg.dev."
  visibility = "private"

  private_visibility_config {
    networks {
      network_url = var.network_id
    }
  }
}

resource "google_dns_record_set" "pkg_dev_a" {
  managed_zone = google_dns_managed_zone.pkg_dev.name
  name         = "pkg.dev."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.4", "199.36.153.5", "199.36.153.6", "199.36.153.7"]
}

resource "google_dns_record_set" "pkg_dev_wildcard" {
  managed_zone = google_dns_managed_zone.pkg_dev.name
  name         = "*.pkg.dev."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["pkg.dev."]
}

# gcr.io (Artifact Registry and Container Registry) resolves to the restricted
# VIP too, so nodes can pull images without a route to the internet.
resource "google_dns_managed_zone" "gcr_io" {
  name       = "${var.name}-gcr-io"
  dns_name   = "gcr.io."
  visibility = "private"

  private_visibility_config {
    networks {
      network_url = var.network_id
    }
  }
}

resource "google_dns_record_set" "gcr_io_a" {
  managed_zone = google_dns_managed_zone.gcr_io.name
  name         = "gcr.io."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.4", "199.36.153.5", "199.36.153.6", "199.36.153.7"]
}

resource "google_dns_record_set" "gcr_io_wildcard" {
  managed_zone = google_dns_managed_zone.gcr_io.name
  name         = "*.gcr.io."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["gcr.io."]
}

resource "google_compute_firewall" "deny_all_egress" {
  name      = "${var.name}-workers-deny-egress"
  network   = var.network_name
  direction = "EGRESS"
  priority  = 65000

  destination_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }

  target_service_accounts = [var.node_account]

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_google_apis" {
  name      = "${var.name}-workers-allow-google"
  network   = var.network_name
  direction = "EGRESS"
  priority  = 1000

  destination_ranges      = ["199.36.153.4/30"]
  target_service_accounts = [var.node_account]

  allow {
    protocol = "tcp"
    ports    = ["443"]
  }
}

resource "google_compute_firewall" "allow_proxy" {
  name      = "${var.name}-workers-allow-proxy"
  network   = var.network_name
  direction = "EGRESS"
  priority  = 1000

  destination_ranges      = [var.egress_cidr]
  target_service_accounts = [var.node_account]

  allow {
    protocol = "tcp"
    ports    = ["3128"]
  }
}

resource "google_compute_firewall" "allow_control_plane" {
  name      = "${var.name}-workers-allow-control-plane"
  network   = var.network_name
  direction = "EGRESS"
  priority  = 1000

  destination_ranges      = [var.control_plane_cidr]
  target_service_accounts = [var.node_account]

  allow {
    protocol = "tcp"
    ports    = ["443", "10250"]
  }
}

resource "google_compute_firewall" "allow_internal" {
  name      = "${var.name}-workers-allow-internal"
  network   = var.network_name
  direction = "EGRESS"
  priority  = 1000

  destination_ranges      = var.worker_cidrs
  target_service_accounts = [var.node_account]

  allow {
    protocol = "all"
  }
}
