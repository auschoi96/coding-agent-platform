#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 5285f37..4211685 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -21,6 +21,7 @@
 # MAGIC - **cap-ci's access:**
 # MAGIC   - cap-ci joins the workspace `admins` group;
 # MAGIC   - you get `servicePrincipal.user` on cap-ci, so you can start runs as cap-ci;
+# MAGIC   - cap-ci gets `servicePrincipal.manager` on cap-eval, whose rule set Terraform takes over;
 # MAGIC   - cap-ci gets its grants on the catalog and read access to the release volume.
 # MAGIC - **`<catalog>.cap_secrets`:** it holds cap-trial's OAuth secret, minted straight into it and shown nowhere, which cap-eval can read.
 # MAGIC - **The grants a metastore admin makes** (quickstart step 1), each only if it's missing: cap-ci reads `system.ai_gateway`,
@@ -71,6 +72,7 @@ SECRETS, TRIAL_SECRET = "cap_secrets", "cap_trial_oauth"
 SERVICE_PRINCIPALS = ["cap-ci", "cap-probe", "cap-eval", "cap-trial"]
 CI_CATALOG_GRANTS = ["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"]  # dev's, read 2026-11-22
 RUN_AS_ROLE = "roles/servicePrincipal.user"
+MANAGER_ROLE = "roles/servicePrincipal.manager"
 SECRET_DAYS, SECRET_WARN_DAYS = 90, 14
 ENVIRONMENT = re.compile(r"[a-z][a-z0-9-]{0,39}")  # cap-deploy's, which is infra/terraform/workspace's
 ACCOUNT_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
@@ -411,39 +413,64 @@ def in_admins(client, ci: dict, write: bool, rows: list, save) -> None:
     step(rows, "admins", "DONE", "added cap-ci to admins")
 
 
-def run_as_rule(client, account: str, ci: dict, admin: str, write: bool, rows: list) -> None:
-    """The admin's servicePrincipal.user on cap-ci, so the admin can submit a run as cap-ci: in 4a, the admin's run_as is the approval
-    (plan, "PR-2 splits"), until PR-2b's approvals table. The rule set is read, merged and written back by its etag, so every rule
-    already there (the Manager rule) stays, and a change in between is retried. The principal is users/<email>, as dev's Terraform
-    applies it on cap-eval's rule set (infra/terraform/workspace/main.tf, eval_job_deployers). No Terraform manages cap-ci's."""
-    name = f"accounts/{account}/servicePrincipals/{ci['application_id']}/ruleSets/default"
-    principal = f"users/{admin}"
+def sp_role(client, account: str, sp: dict, sp_name: str, role: str, principal: str, who: str, label: str, write: bool, rows: list,
+            denied: str = "") -> None:
+    """A role on one of the kit's SPs for a principal, merged into the SP's rule set: read, merged and written back by its etag, so
+    every rule already there stays (the creator's Manager rule), and a change in between is retried. A refused read or write stops
+    the run, unless `denied` gives the FIX row's words for it instead."""
+    name = f"accounts/{account}/servicePrincipals/{sp['application_id']}/ruleSets/default"
     proxy = client.account_access_control_proxy
+    holds, lacks = ("hold", "don't hold") if who == "you" else ("holds", "doesn't hold")
+
+    def refused(what: str) -> None:
+        if not denied:
+            raise Stop(f"you can't {what} {sp_name}'s rule set: a service principal's manager or an account admin can")
+        step(rows, label, "FIX", f"you can't {what} {sp_name}'s rule set, so whether {who} {holds} {role} on it isn't known", denied)
+
     for _ in range(3):
         try:
             current = proxy.get_rule_set(name=name, etag="")
         except PermissionDenied:
-            raise Stop("you can't read cap-ci's rule set: a service principal's manager or an account admin can") from None
+            return refused("read")
         rules = list(current.grant_rules or [])
-        if any(r.role == RUN_AS_ROLE and principal in (r.principals or []) for r in rules):
-            step(rows, "run as", "ALREADY", f"you hold {RUN_AS_ROLE} on cap-ci")
+        if any(r.role == role and principal in (r.principals or []) for r in rules):
+            step(rows, label, "ALREADY", f"{who} {holds} {role} on {sp_name}")
             return
         if not write:
-            step(rows, "run as", "TODO", f"you don't hold {RUN_AS_ROLE} on cap-ci", "Run with mode prepare: it grants it.")
+            step(rows, label, "TODO", f"{who} {lacks} {role} on {sp_name}", "Run with mode prepare: it grants it.")
             return
-        merged = [GrantRule(role=r.role, principals=list(r.principals or []) + ([principal] if r.role == RUN_AS_ROLE else []))
-                  for r in rules]
-        if not any(r.role == RUN_AS_ROLE for r in rules):
-            merged.append(GrantRule(role=RUN_AS_ROLE, principals=[principal]))
+        merged = [GrantRule(role=r.role, principals=list(r.principals or []) + ([principal] if r.role == role else [])) for r in rules]
+        if not any(r.role == role for r in rules):
+            merged.append(GrantRule(role=role, principals=[principal]))
         try:
             proxy.update_rule_set(name=name, rule_set=RuleSetUpdateRequest(name=name, etag=current.etag, grant_rules=merged))
         except (ResourceConflict, Aborted):  # most likely a moved etag (409 covers other conflicts too): read it again, three times
             continue
         except PermissionDenied:
-            raise Stop("you can't change cap-ci's rule set: a service principal's manager or an account admin can") from None
-        step(rows, "run as", "DONE", f"granted you {RUN_AS_ROLE} on cap-ci, keeping its {len(rules)} rule(s)")
+            return refused("change")
+        step(rows, label, "DONE", f"granted {who} {role} on {sp_name}, keeping its {len(rules)} rule(s)")
         return
-    raise Stop("cap-ci's rule set changed three times while this step ran: run prepare again")
+    raise Stop(f"{sp_name}'s rule set changed three times while this step ran: run prepare again")
+
+
+def run_as_rule(client, account: str, ci: dict, admin: str, write: bool, rows: list) -> None:
+    """The admin's servicePrincipal.user on cap-ci, so the admin can submit a run as cap-ci: in 4a, the admin's run_as is the approval
+    (plan, "PR-2 splits"), until PR-2b's approvals table. The principal is users/<email>, as dev's Terraform applies it on cap-eval's
+    rule set (infra/terraform/workspace/main.tf, eval_job_deployers). No Terraform manages cap-ci's."""
+    sp_role(client, account, ci, "cap-ci", RUN_AS_ROLE, f"users/{admin}", "you", "run as", write, rows)
+
+
+def eval_manager_rule(client, account: str, ci: dict, eval_sp: dict, write: bool, rows: list) -> None:
+    """cap-ci's servicePrincipal.manager on cap-eval: quickstart step 1's "make cap-ci a manager of cap-eval". Terraform's
+    databricks_access_control_rule_set.eval (infra/terraform/workspace/main.tf) takes cap-eval's rule set over, and cap-ci can only
+    write it as one of its managers. That resource is authoritative: its apply sets the rules to Terraform's (cap-ci as manager and
+    user), so the creator's Manager rule this keeps goes then, as on dev. The principal is the form Terraform writes for an SP
+    (dev's Terraform-managed rule set holds servicePrincipals/<cap-ci's application ID>, read 2026-11-23). After that apply the set is
+    Terraform's, so a refused read or write is a FIX row, not a stop: the rest of the identities step still runs."""
+    sp_role(client, account, eval_sp, "cap-eval", MANAGER_ROLE, f"servicePrincipals/{ci['application_id']}", "cap-ci", "manages cap-eval",
+            write, rows, denied="After Terraform's apply, cap-eval's rule set is Terraform's (infra/terraform/workspace/main.tf, "
+                                "databricks_access_control_rule_set.eval: cap-ci manages it). Before that apply, an account admin or "
+                                "a manager of cap-eval makes cap-ci its manager.")
 
 
 def privileges(client, securable: str, full_name: str, principal: str) -> set[str]:
@@ -557,6 +584,7 @@ def identities(client, me, write: bool, catalog: str, env: str, typed_account: s
     if write:
         save()  # a found membership is recorded too
     run_as_rule(client, account, ci, me.user_name, write, rows)
+    eval_manager_rule(client, account, ci, sps["cap-eval"], write, rows)
     grant(client, "catalog", catalog, ci["application_id"], "cap-ci", CI_CATALOG_GRANTS, write, rows)
     if admin_schema(client, catalog, SECRETS, me.user_name, write, rows, "secrets schema"):
         secret = trial_secret(client, catalog, sps["cap-trial"], write, rows, token_check, now)
CAP_KIT_ORACLE_PATCH_EOF
