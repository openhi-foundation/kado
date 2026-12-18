variable "name" {
  type = string
}

variable "region" {
  type = string
}

variable "network_id" {
  type = string
}

variable "network_name" {
  type = string
}

variable "egress_cidr" {
  type = string
}

variable "worker_cidrs" {
  description = "The workers' own ranges, which stay reachable from each other."
  type        = list(string)
}

variable "node_account" {
  description = "The worker nodes' service account, which the firewall rules apply to."
  type        = string
}

variable "control_plane_cidr" {
  type = string
}
