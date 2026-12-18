variable "name" {
  type = string
}

variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "labels" {
  type = map(string)
}

variable "network_id" {
  type = string
}

variable "subnet_id" {
  type = string
}

variable "pods_range_name" {
  type = string
}

variable "services_range_name" {
  type = string
}

variable "control_plane_cidr" {
  type = string
}

variable "authorized_cidrs" {
  description = "Name to CIDR of networks allowed to reach the control plane. Empty makes the endpoint private."
  type        = map(string)
  default     = {}
}

variable "namespace" {
  type = string
}

variable "kubernetes_account" {
  type = string
}

variable "deletion_protection" {
  type = bool
}
