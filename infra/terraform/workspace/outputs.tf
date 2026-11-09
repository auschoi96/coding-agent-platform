output "service_principals" {
  description = "Application IDs of the kit service principals."
  value = {
    ci              = data.databricks_service_principal.ci.application_id
    probe           = data.databricks_service_principal.probe.application_id
    image_publisher = try(data.databricks_service_principal.image_publisher[0].application_id, null)
    eval            = data.databricks_service_principal.eval.application_id
    provisioning    = try(data.databricks_service_principal.provisioning[0].application_id, null)
  }
}

output "killed_model_services" {
  description = "Org model services the kill switch has cut off (config/<environment>/kill-switch.json)."
  value       = local.killed_model_services
  precondition {
    condition     = length(setsubtract(local.killed_model_services, local.model_services)) == 0
    error_message = "kill-switch.json names a model service this module doesn't grant on: a typo would leave the service live."
  }
}
