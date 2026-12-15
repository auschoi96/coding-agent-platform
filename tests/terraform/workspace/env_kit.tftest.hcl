# Checks one environment's real config/<environment>/kit.yaml with mock providers: it must pass every kit.yaml check and plan.
# From infra/terraform/workspace with this suite copied into tests/, run once per config/*/kit.yaml.
#   terraform test -filter=tests/env_kit.tftest.hcl -var environment=<env>

mock_provider "databricks" {}
mock_provider "restful" {}

variables {
  ci_client_secret = "test-only"
}

run "environment_kit_yaml_plans" {
  command = plan
}
