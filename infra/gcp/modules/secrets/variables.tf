variable "name" {
  type = string
}

variable "secret_names" {
  type = list(string)
}

variable "labels" {
  type = map(string)
}
