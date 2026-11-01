# Server-enforced monthly spend limits for coding agents, per user, with group overrides. Rate limits and EXECUTE grants live in
# bundles/core and infra/terraform/workspace; see README.md for how the three fit together.

data "databricks_group" "override" {
  for_each     = var.group_overrides
  display_name = each.key
}

resource "databricks_budget" "coding_agents" {
  display_name  = var.budget_name
  resource_type = "BUDGET_RESOURCE_TYPE_UNITY_AI_GATEWAY"

  dynamic "filter" {
    for_each = length(var.workspace_ids) > 0 ? [1] : []
    content {
      workspace_id {
        operator = "IN"
        values   = var.workspace_ids
      }
    }
  }

  alert_configurations {
    time_period        = "MONTH"
    trigger_type       = "CUMULATIVE_SPENDING_EXCEEDED"
    quantity_type      = "LIST_PRICE_DOLLARS_USD"
    quantity_threshold = tostring(var.per_user_monthly_usd)
    scope_type         = "ALERT_CONFIGURATION_SCOPE_TYPE_PER_USER"

    dynamic "principal_overrides" {
      for_each = var.group_overrides
      content {
        principal_id       = data.databricks_group.override[principal_overrides.key].id
        override_threshold = tostring(principal_overrides.value)
      }
    }

    dynamic "action_configurations" {
      for_each = var.block_usage ? [1] : []
      content {
        action_type = "BLOCK_USAGE"
      }
    }

    dynamic "action_configurations" {
      for_each = var.alert_emails
      content {
        action_type = "EMAIL_NOTIFICATION"
        target      = action_configurations.value
      }
    }
  }

  dynamic "alert_configurations" {
    for_each = var.shared_monthly_usd == null ? [] : [var.shared_monthly_usd]
    content {
      time_period        = "MONTH"
      trigger_type       = "CUMULATIVE_SPENDING_EXCEEDED"
      quantity_type      = "LIST_PRICE_DOLLARS_USD"
      quantity_threshold = tostring(alert_configurations.value)
      scope_type         = "ALERT_CONFIGURATION_SCOPE_TYPE_SHARED"

      dynamic "action_configurations" {
        for_each = var.alert_emails
        content {
          action_type = "EMAIL_NOTIFICATION"
          target      = action_configurations.value
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = var.block_usage || length(var.alert_emails) > 0
      error_message = "A limit needs an action: set block_usage = true or give alert_emails."
    }
    precondition {
      condition     = var.shared_monthly_usd == null || length(var.alert_emails) > 0
      error_message = "A shared limit only sends email, so it needs alert_emails."
    }
  }
}
