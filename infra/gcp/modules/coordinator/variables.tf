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

variable "image" {
  type = string
}

variable "public" {
  type = bool
}

variable "invokers" {
  type = list(string)
}

variable "state_database" {
  type = string
}

variable "artifact_bucket" {
  type = string
}

variable "secret_ids" {
  description = "Secret short name mapped to its Secret Manager id."
  type        = map(string)
}

variable "deletion_protection" {
  type = bool
}
