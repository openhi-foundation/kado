variable "project_id" {
  description = "The GCP project everything is created in."
  type        = string
}

variable "region" {
  description = "The region the coordinator, state store, bucket and worker pool live in."
  type        = string
}

variable "name_prefix" {
  description = "What every resource's name starts with, before the environment."
  type        = string
  default     = "kado"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,9}$", var.name_prefix))
    error_message = "Lowercase letters, digits and dashes, starting with a letter, at most 10 long, so service account ids stay under 30 characters."
  }
}

variable "environment" {
  description = "The environment's name, such as dev or prod. Part of every resource's name."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{1,7}$", var.environment))
    error_message = "Lowercase letters and digits, starting with a letter, at most 8 long."
  }
}

variable "labels" {
  description = "Extra labels for every resource that takes them, such as an owner or cost center."
  type        = map(string)
  default     = {}
}

variable "coordinator_image" {
  description = "The coordinator's container image, as a full Artifact Registry (or other registry) path with a tag or digest."
  type        = string
}

variable "coordinator_public" {
  description = "Whether anyone on the internet may call the coordinator's URL (it authenticates its own callers). When false, only the identities in coordinator_invokers may."
  type        = bool
  default     = false
}

variable "coordinator_invokers" {
  description = "IAM members (user:, group:, serviceAccount:) allowed to invoke the coordinator when coordinator_public is false."
  type        = list(string)
  default     = []
}

variable "worker_namespace" {
  description = "The Kubernetes namespace the worker pods run in."
  type        = string
  default     = "kado-workers"
}

variable "worker_service_account_name" {
  description = "The Kubernetes service account the worker pods run as. It is the only one that may act as the worker's Google service account."
  type        = string
  default     = "kado-worker"
}

variable "network_cidr" {
  description = "The worker subnet's range."
  type        = string
  default     = "10.20.0.0/20"
}

variable "pods_cidr" {
  description = "The worker pods' secondary range."
  type        = string
  default     = "10.24.0.0/14"
}

variable "services_cidr" {
  description = "The worker cluster's services' secondary range."
  type        = string
  default     = "10.28.0.0/20"
}

variable "control_plane_cidr" {
  description = "The worker cluster's private control plane range (a /28)."
  type        = string
  default     = "172.16.0.0/28"
}

variable "control_plane_authorized_cidrs" {
  description = "Networks (name to CIDR) allowed to reach the worker cluster's control plane endpoint. When empty, the endpoint is private and only reachable from inside the VPC."
  type        = map(string)
  default     = {}
}

variable "egress_cidr" {
  description = "The egress subnet's range: the only place with a route to the internet."
  type        = string
  default     = "10.21.0.0/24"
}

variable "secret_names" {
  description = "The secrets the coordinator reads. Each secret is created with a random first version; an operator adds the real value."
  type        = list(string)
  default     = ["operator-token", "decoy-key", "github-app", "github-account"]
}

variable "artifact_retention_days" {
  description = "Days before an artifact is deleted. 0 keeps them forever."
  type        = number
  default     = 0
}

variable "deletion_protection" {
  description = "Whether the state store, bucket and cluster refuse to be destroyed. Turn off only for throwaway environments."
  type        = bool
  default     = true
}
