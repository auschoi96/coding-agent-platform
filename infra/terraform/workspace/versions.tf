terraform {
  required_version = "~> 1.17.1"

  required_providers {
    databricks = {
      source  = "databricks/databricks"
      version = "1.140.0"
    }
    restful = {
      source  = "magodo/restful"
      version = "0.25.2"
    }
  }

  # State lives in the kit's Lakebase project (bundles/core resources/tfstate.yml), database databricks_postgres.
  # Set PG_CONN_STR and PGPASSWORD (a 1h Lakebase credential) before init; see README.md.
  backend "pg" {
    schema_name = "cap_workspace_dev"
  }
}
