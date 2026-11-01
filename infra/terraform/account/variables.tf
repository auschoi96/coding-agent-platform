variable "account_id" {
  description = "Databricks account ID."
  type        = string
}

variable "budget_name" {
  description = "Display name of the Unity Gateway budget."
  type        = string
  default     = "cap-coding-agents"
}

variable "per_user_monthly_usd" {
  description = "Monthly spend limit that applies to each user, in USD at list price."
  type        = number

  validation {
    condition     = var.per_user_monthly_usd > 0
    error_message = "per_user_monthly_usd must be greater than 0."
  }
}

variable "group_overrides" {
  description = "Account group display name -> monthly USD limit for each member. The highest limit wins for a user in several groups. At most 100 overrides per budget."
  type        = map(number)
  default     = {}

  validation {
    condition     = length(var.group_overrides) <= 100 && alltrue([for v in values(var.group_overrides) : v > 0])
    error_message = "At most 100 group overrides, each greater than 0."
  }
}

variable "block_usage" {
  description = "Block a user's requests once their limit is reached. Blocking is approximate: requests in flight finish, and a user can be blocked a little early. When false, the limit only sends email."
  type        = bool
  default     = true
}

variable "shared_monthly_usd" {
  description = "Monthly limit for all users together; email only (a blocking shared limit would stop everyone). null turns it off."
  type        = number
  default     = null
}

variable "alert_emails" {
  description = "Addresses that get an email when a limit is reached. Required when block_usage is false or a shared limit is set."
  type        = list(string)
  default     = []
}

variable "workspace_ids" {
  description = "Count only spend from these workspaces. Empty counts every workspace in the account."
  type        = list(number)
  default     = []
}
