# Checks one environment's real config/<environment>/kit.yaml with mock providers: it must pass every kit.yaml check and plan.
# config-check runs it for every config/*/kit.yaml:
#   terraform test -filter=tests/env_kit.tftest.hcl -var environment=<env>

mock_provider "databricks" {}
mock_provider "restful" {}

variables {
  ci_client_secret = "test-only"
}

run "environment_kit_yaml_plans" {
  command = plan
}
