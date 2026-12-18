output "egress_ip" {
  value = google_compute_address.egress.address
}

output "egress_subnet_id" {
  value = google_compute_subnetwork.egress.id
}
