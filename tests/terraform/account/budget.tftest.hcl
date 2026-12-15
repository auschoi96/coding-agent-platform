# Copy tests/terraform/account to infra/terraform/account/tests in a disposable checkout.
# Run terraform test from infra/terraform/account with a mocked provider and no credentials.
mock_provider "databricks" {}

variables {
  account_id           = "00000000-0000-0000-0000-000000000000"
  per_user_monthly_usd = 100
}

run "default_blocks_each_user_at_the_limit" {
  command = plan

  assert {
    condition     = databricks_budget.coding_agents.resource_type == "BUDGET_RESOURCE_TYPE_UNITY_AI_GATEWAY"
    error_message = "The budget must be scoped to Unity AI Gateway; BLOCK_USAGE is only valid there."
  }
  assert {
    condition     = length(databricks_budget.coding_agents.alert_configurations) == 1
    error_message = "Without a shared limit there is one alert, the per-user one."
  }
  assert {
    condition = alltrue([for ac in databricks_budget.coding_agents.alert_configurations :
      ac.scope_type == "ALERT_CONFIGURATION_SCOPE_TYPE_PER_USER" && ac.quantity_threshold == "100"
    ])
    error_message = "The per-user alert must carry the per-user limit."
  }
  assert {
    condition = alltrue([for ac in databricks_budget.coding_agents.alert_configurations :
      [for a in ac.action_configurations : a.action_type] == ["BLOCK_USAGE"]
    ])
    error_message = "By default the only action is BLOCK_USAGE."
  }
}

run "group_override_raises_the_limit_for_a_group" {
  command = plan

  variables {
    group_overrides = { "power-users" = 300 }
  }

  override_data {
    target = data.databricks_group.override["power-users"]
    values = { id = "123" }
  }

  assert {
    condition = alltrue([for ac in databricks_budget.coding_agents.alert_configurations :
      length(ac.principal_overrides) == 1 && alltrue([for o in ac.principal_overrides : o.override_threshold == "300"])
    ])
    error_message = "The group override must set 300 on the per-user alert."
  }
}

run "shared_limit_only_emails" {
  command = plan

  variables {
    shared_monthly_usd = 5000
    alert_emails       = ["finops@example.com"]
  }

  assert {
    condition     = length(databricks_budget.coding_agents.alert_configurations) == 2
    error_message = "A shared limit adds a second alert."
  }
  assert {
    condition = alltrue([for ac in databricks_budget.coding_agents.alert_configurations :
      ac.scope_type == "ALERT_CONFIGURATION_SCOPE_TYPE_SHARED" ?
      [for a in ac.action_configurations : a.action_type] == ["EMAIL_NOTIFICATION"] :
      contains([for a in ac.action_configurations : a.action_type], "BLOCK_USAGE")
    ])
    error_message = "The shared alert must only email; the per-user alert must still block."
  }
}

run "workspace_filter_is_optional" {
  command = plan

  variables {
    workspace_ids = [7474652437380126]
  }

  assert {
    condition     = length(databricks_budget.coding_agents.filter) == 1
    error_message = "workspace_ids must add a workspace filter."
  }
}

run "a_limit_without_an_action_is_refused" {
  command = plan

  variables {
    block_usage = false
  }

  expect_failures = [databricks_budget.coding_agents]
}

run "a_shared_limit_without_email_is_refused" {
  command = plan

  variables {
    shared_monthly_usd = 5000
  }

  expect_failures = [databricks_budget.coding_agents]
}

run "a_zero_limit_is_refused" {
  command = plan

  variables {
    per_user_monthly_usd = 0
  }

  expect_failures = [var.per_user_monthly_usd]
}
