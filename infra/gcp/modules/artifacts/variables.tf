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

variable "retention_days" {
  type = number
}

variable "deletion_protection" {
  type = bool
}

variable "writers" {
  description = "IAM members that may read and write objects (the coordinator, never a worker)."
  type        = list(string)
}
