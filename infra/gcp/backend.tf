terraform {
  # State lives in a bucket the operator creates once, before the first apply,
  # and names at init:
  #   tofu init -backend-config="bucket=<state bucket>"
  backend "gcs" {}
}
