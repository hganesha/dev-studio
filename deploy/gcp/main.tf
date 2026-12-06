terraform {
  required_version = ">= 1.6"
  required_providers {
    google = { source = "hashicorp/google", version = "~> 7.0" }
  }
}

variable "project" { type = string }
variable "region" { type = string }
variable "zone" { type = string }
variable "name" {
  type    = string
  default = "studio-pilot"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{5,18}$", var.name))
    error_message = "Choose a short lowercase pool name."
  }
}
variable "subnetwork" { type = string }
variable "worker_image" { type = string }
variable "controller_account" { type = string }
variable "controller_origin" {
  type = string
  validation {
    condition     = can(regex("^https://[a-z0-9.-]+(:[0-9]+)?$", var.controller_origin))
    error_message = "Supply the HTTPS origin without a trailing slash."
  }
}

provider "google" {
  project = var.project
  region  = var.region
  zone    = var.zone
}

resource "google_service_account" "worker" {
  account_id = "${var.name}-worker"
}
resource "google_service_account" "builder" {
  account_id = "${var.name}-builder"
}

resource "google_artifact_registry_repository" "images" {
  location      = var.region
  repository_id = var.name
  format        = "DOCKER"
}
resource "google_artifact_registry_repository_iam_member" "images" {
  for_each = {
    worker     = { role = "reader", email = google_service_account.worker.email }
    builder    = { role = "writer", email = google_service_account.builder.email }
    controller = { role = "writer", email = var.controller_account }
  }
  location   = var.region
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.${each.value.role}"
  member     = "serviceAccount:${each.value.email}"
}
resource "google_project_iam_member" "logs" {
  project = var.project
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.builder.email}"
}
resource "google_service_account_iam_member" "use_builder" {
  service_account_id = google_service_account.builder.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${var.controller_account}"
}
resource "google_project_iam_custom_role" "controller" {
  role_id = "${replace(var.name, "-", "_")}_controller"
  title   = "Studio build and zonal pool operator"
  permissions = [
    "cloudbuild.builds.create", "cloudbuild.builds.get", "cloudbuild.builds.list", "cloudbuild.builds.update",
    "compute.instanceGroupManagers.get", "compute.instanceGroupManagers.update", "compute.instances.get",
    "compute.instances.list", "compute.instanceGroups.get", "compute.instanceGroups.list",
    "compute.instances.delete", "compute.instances.create", "compute.instanceTemplates.useReadOnly",
    "compute.subnetworks.use", "compute.disks.create", "compute.images.useReadOnly",
    "serviceusage.services.use"
  ]
}
resource "google_project_iam_member" "controller" {
  project = var.project
  role    = google_project_iam_custom_role.controller.id
  member  = "serviceAccount:${var.controller_account}"
}

resource "google_compute_instance_template" "worker" {
  name_prefix  = "${var.name}-"
  machine_type = "e2-standard-4"
  disk {
    boot         = true
    auto_delete  = true
    source_image = var.worker_image
    disk_size_gb = 80
  }
  network_interface {
    subnetwork = var.subnetwork
  }
  service_account {
    email  = google_service_account.worker.email
    scopes = ["cloud-platform"]
  }
  metadata = {
    enable-oslogin         = "TRUE"
    block-project-ssh-keys = "TRUE"
    studio-origin          = var.controller_origin
    registry-host          = "${var.region}-docker.pkg.dev"
  }
  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }
  lifecycle { create_before_destroy = true }
}
resource "google_compute_instance_group_manager" "workers" {
  name               = var.name
  base_instance_name = var.name
  zone               = var.zone
  target_size        = 0
  version {
    instance_template = google_compute_instance_template.worker.self_link_unique
  }
  lifecycle { ignore_changes = [target_size] }
}
output "build_account" { value = google_service_account.builder.email }
output "worker_account" { value = google_service_account.worker.email }
output "group" { value = google_compute_instance_group_manager.workers.name }
output "repository" { value = google_artifact_registry_repository.images.repository_id }
