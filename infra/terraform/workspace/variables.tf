variable "databricks_profile" {
  description = "Databricks CLI profile for local runs. Leave null in CI, which authenticates with DATABRICKS_HOST/CLIENT_ID/CLIENT_SECRET."
  type        = string
  default     = null
}

variable "catalog" {
  description = "Catalog that holds the kit's cap_* schemas (created by bundles/core)."
  type        = string
  default     = "austin_choi_coding_agent_sandbox"
}
