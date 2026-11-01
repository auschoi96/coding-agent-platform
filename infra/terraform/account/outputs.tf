output "budget_configuration_id" {
  description = "UUID of the budget. Set it as budget_id in the coding-agent config's smart_defaults so ug can pick cheaper defaults as spend grows."
  value       = databricks_budget.coding_agents.budget_configuration_id
}
