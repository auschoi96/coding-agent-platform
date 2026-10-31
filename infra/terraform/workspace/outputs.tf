output "service_principals" {
  description = "Application IDs of the kit service principals."
  value = {
    ci              = databricks_service_principal.ci.application_id
    probe           = databricks_service_principal.probe.application_id
    image_publisher = databricks_service_principal.image_publisher.application_id
    eval            = databricks_service_principal.eval.application_id
  }
}
