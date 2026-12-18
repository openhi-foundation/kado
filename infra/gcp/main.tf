locals {
  name   = "${var.name_prefix}-${var.environment}"
  labels = merge(var.labels, { application = var.name_prefix, environment = var.environment })
}

module "network" {
  source = "./modules/network"

  name          = local.name
  region        = var.region
  network_cidr  = var.network_cidr
  pods_cidr     = var.pods_cidr
  services_cidr = var.services_cidr

  depends_on = [google_project_service.enabled]
}

module "state" {
  source = "./modules/state"

  name                = local.name
  project_id          = var.project_id
  region              = var.region
  deletion_protection = var.deletion_protection

  depends_on = [google_project_service.enabled]
}

module "secrets" {
  source = "./modules/secrets"

  name         = local.name
  secret_names = var.secret_names
  labels       = local.labels

  depends_on = [google_project_service.enabled]
}

module "artifacts" {
  source = "./modules/artifacts"

  name                = local.name
  project_id          = var.project_id
  region              = var.region
  labels              = local.labels
  retention_days      = var.artifact_retention_days
  deletion_protection = var.deletion_protection
  # Workers get no bucket role: the coordinator hands each one per-object V4
  # signed URLs, so one tenant's worker can't reach another's artifacts.
  writers = [
    "serviceAccount:${module.coordinator.service_account_email}",
  ]

  depends_on = [google_project_service.enabled]
}

module "coordinator" {
  source = "./modules/coordinator"

  name                = local.name
  project_id          = var.project_id
  region              = var.region
  labels              = local.labels
  image               = var.coordinator_image
  public              = var.coordinator_public
  invokers            = var.coordinator_invokers
  state_database      = module.state.database_name
  artifact_bucket     = module.artifacts.bucket_name
  secret_ids          = module.secrets.secret_ids
  deletion_protection = var.deletion_protection

  depends_on = [google_project_service.enabled]
}

module "workers" {
  source = "./modules/workers"

  name                = local.name
  project_id          = var.project_id
  region              = var.region
  labels              = local.labels
  network_id          = module.network.network_id
  subnet_id           = module.network.worker_subnet_id
  pods_range_name     = module.network.pods_range_name
  services_range_name = module.network.services_range_name
  control_plane_cidr  = var.control_plane_cidr
  authorized_cidrs    = var.control_plane_authorized_cidrs
  namespace           = var.worker_namespace
  kubernetes_account  = var.worker_service_account_name
  deletion_protection = var.deletion_protection

  depends_on = [google_project_service.enabled]
}

module "egress" {
  source = "./modules/egress"

  name               = local.name
  region             = var.region
  network_id         = module.network.network_id
  network_name       = module.network.network_name
  egress_cidr        = var.egress_cidr
  worker_cidrs       = [var.network_cidr, var.pods_cidr]
  node_account       = module.workers.node_service_account_email
  control_plane_cidr = var.control_plane_cidr
}
