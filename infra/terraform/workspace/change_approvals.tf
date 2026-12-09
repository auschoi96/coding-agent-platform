# Change-set approvals (M17 PR-2b): one row per approval, inserted by an approver as themselves (the bootstrap notebook's approve
# mode). cap-deploy's apply mode proves each row's author from the table's Delta history, never from a column: the commit's userId must
# be a SCIM user (no service principal, cap-ci included) and a direct member of the approvers group. So the table must stay
# append-only, keep row tracking (a row's _metadata.row_commit_version names its commit) and keep its log for ten years (a 30-day
# default would drop version 0, the creation, out of DESCRIBE HISTORY). Terraform only creates it: the provider's updates are ALTERs
# (ADD or CHANGE COLUMN, a re-set SET TBLPROPERTIES), which apply would then refuse for good, since history can't be rewritten. So
# ignore_changes = all: an edit to this block, a provider upgrade that diffs it, or a new warehouse_id plans nothing. A change is a new
# change_approvals_vN, re-pinned. Drift isn't shown in plans; cap-deploy's apply checks the table itself (approvals.py).

# The account group whose direct members may approve this environment's change sets. Unity Catalog grants nothing to a workspace-local
# group, so it's an account group, named with the workspace ID because account group names are account-wide. The bootstrap's prepare
# makes it through the workspace's proxy to the account SCIM API (or adopts one an account admin made) and adds the admin running it,
# so approval is single-person until someone who manages the group adds a second approver (gap 83). It needn't be assigned to the
# workspace, so it's named here, not read: a grant to a group that doesn't exist fails the apply, naming it.
locals {
  approvers_group = "cap-approvers-${local.kit.workspace_id}-${var.environment}"
}

resource "databricks_sql_table" "change_approvals" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_obs"
  name               = "change_approvals_v1"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per approval of a change set (PR-10), inserted by an approver as themselves. Its author is read from the table's history (DESCRIBE HISTORY and _metadata.row_commit_version), never from a column. Append-only; never edit or delete it."
  # All four go in the creating commit and are never changed (ignore_changes below); ops/cap_kit_ops/approvals.py refuses the table
  # without any one of them. autoCompact off (the owner): fewer rewrites and an idle VACUUM.
  properties = {
    "delta.appendOnly"               = "true"
    "delta.enableRowTracking"        = "true"
    "delta.autoOptimize.autoCompact" = "false"
    "delta.logRetentionDuration"     = "interval 3650 days"
  }

  column {
    name     = "change_id"
    type     = "string"
    nullable = false
    comment  = "The change set's id (its change.json id, the folder under cap_ops/changes)."
  }
  column {
    name     = "env"
    type     = "string"
    nullable = false
  }
  column {
    name     = "base_release"
    type     = "string"
    nullable = false
    comment  = "The change's base: the release anchor it was drafted on."
  }
  column {
    name     = "base_inputs"
    type     = "string"
    nullable = false
    comment  = "The change's base: the applied inputs' digest it was drafted on."
  }
  column {
    name     = "tree_release"
    type     = "string"
    nullable = false
  }
  column {
    name     = "tree_inputs"
    type     = "string"
    nullable = false
  }
  column {
    name     = "envelope_sha256"
    type     = "string"
    nullable = false
    comment  = "The plan envelope's hash: every stage's planned keys and actions, which apply may not go beyond."
  }
  column {
    name    = "verdict_id"
    type    = "string"
    comment = "The change's eval verdict (PR-12). Null and unchecked until then."
  }
  column {
    name    = "note"
    type    = "string"
    comment = "The approver's note. Informational."
  }

  # The provider creates managed Delta tables with CREATE OR REPLACE, so a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
  depends_on = [databricks_grant.obs_ci]
}

# MODIFY is INSERT here (appendOnly refuses UPDATE and DELETE). A databricks_grant is authoritative for its principal on its securable,
# and both are the kit's own.
resource "databricks_grant" "change_approvals" {
  table      = databricks_sql_table.change_approvals.id
  principal  = local.approvers_group
  privileges = ["SELECT", "MODIFY"]
}

# cap-draft-change runs as cap-eval and reads change_approvals_v1 during rollback_part to verify
# the target digest was previously approved (draft_change.py:_verify_rollback_digest_approved).
# Read-only SELECT only — NEVER MODIFY (only human direct members of local.approvers_group may insert).
resource "databricks_grant" "change_approvals_eval" {
  table      = databricks_sql_table.change_approvals.id
  principal  = local.kit.eval_client_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "approvers_obs" {
  count      = contains(local.kit.obs_readers, local.approvers_group) ? 0 : 1
  schema     = "${local.kit.catalog}.cap_obs"
  principal  = local.approvers_group
  privileges = ["USE_SCHEMA"]
}
