# Supply a VPC with private service access already configured to opt into durable services.
variable "private_network" {
  type    = string
  default = null
}
locals {
  durable = var.private_network == null ? {} : { primary = var.private_network }
}
data "google_storage_project_service_account" "gcs" {
  for_each = local.durable
}
resource "google_kms_key_ring" "studio" {
  for_each = local.durable
  name     = var.name
  location = var.region
}
resource "google_kms_crypto_key" "objects" {
  for_each        = local.durable
  name            = "objects"
  key_ring        = google_kms_key_ring.studio[each.key].id
  rotation_period = "7776000s"
  lifecycle { prevent_destroy = true }
}
resource "google_kms_crypto_key_iam_member" "objects" {
  for_each      = local.durable
  crypto_key_id = google_kms_crypto_key.objects[each.key].id
  member        = "serviceAccount:${data.google_storage_project_service_account.gcs[each.key].email_address}"
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
}
resource "google_storage_bucket" "objects" {
  for_each                    = local.durable
  name                        = "${var.project}-${var.name}-objects"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning { enabled = true }
  encryption { default_kms_key_name = google_kms_crypto_key.objects[each.key].id }
  depends_on = [google_kms_crypto_key_iam_member.objects]
}
resource "google_storage_bucket_iam_member" "controller" {
  for_each = local.durable
  bucket   = google_storage_bucket.objects[each.key].name
  role     = "roles/storage.objectUser"
  member   = "serviceAccount:${var.controller_account}"
}
resource "google_secret_manager_secret" "wrapping" {
  for_each  = local.durable
  secret_id = "${var.name}-wrapping"
  replication {
    auto {}
  }
}
resource "google_secret_manager_secret_iam_member" "controller" {
  for_each  = local.durable
  secret_id = google_secret_manager_secret.wrapping[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.controller_account}"
}
resource "google_sql_database_instance" "studio" {
  for_each            = local.durable
  name                = var.name
  region              = var.region
  database_version    = "POSTGRES_17"
  deletion_protection = true
  settings {
    tier                        = "db-custom-2-7680"
    edition                     = "ENTERPRISE"
    availability_type           = "REGIONAL"
    disk_autoresize             = true
    deletion_protection_enabled = true
    ip_configuration {
      ipv4_enabled    = false
      private_network = each.value
      ssl_mode        = "ENCRYPTED_ONLY"
    }
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
  }
}
resource "google_sql_database" "studio" {
  for_each = local.durable
  name     = "studio"
  instance = google_sql_database_instance.studio[each.key].name
}
output "storage" {
  value = { for k, b in google_storage_bucket.objects : k => {
    bucket   = b.name
    kmsKeyId = google_kms_crypto_key.objects[k].id
    secret   = google_secret_manager_secret.wrapping[k].secret_id
    database = google_sql_database_instance.studio[k].connection_name
  } }
}
