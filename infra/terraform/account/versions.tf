terraform {
  required_version = "~> 1.17.1"

  required_providers {
    databricks = {
      source  = "databricks/databricks"
      version = "1.140.0"
    }
  }

  # No backend: this layer is plan/validate only (see README.md). An adopter with an account admin sets their own.
}

# Account-level provider. Authenticate with `databricks auth login --host https://accounts.cloud.databricks.com --account-id <id>`
# as an account admin; nothing here needs a workspace.
provider "databricks" {
  host       = "https://accounts.cloud.databricks.com"
  account_id = var.account_id
}
