#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/cap_kit_ops/deploy.py b/ops/cap_kit_ops/deploy.py
index c2e2a59..aab44b8 100644
--- a/ops/cap_kit_ops/deploy.py
+++ b/ops/cap_kit_ops/deploy.py
@@ -393,6 +393,46 @@ def planned_catalog_users(show: dict) -> list[str]:
     return value
 
 
+HISTORY = "/api/2.0/sql/history/queries"
+ERROR_CLASS = re.compile(r"^\[([A-Z0-9_.]+)\]")
+CREATED = re.compile(r"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([`\w.-]+)", re.I)
+
+
+def now_ms() -> int:
+    return int(time.time() * 1000)
+
+
+def failed_statements(client, since_ms: int) -> None:
+    """After a failed apply, the warehouse's own errors (gap 82). The provider says only "statement failed to execute: FAILED" for a
+    table it couldn't create, so cap-deploy reads its own FAILED statements since that apply started from query history, on any
+    warehouse (cap-ci's ID and the window are narrow enough, and Terraform's warehouse is kit.yaml's top-level one, not a bundle's):
+    each one's statement type, the table or view it created, and the error's class, or its first line when it has none. Never the
+    statement's text; an error's first line can quote the kit's own DDL. Nothing here stops the run: any failure, a page of the
+    wrong shape included, is shown by class, and the retry or the stop comes next. One page of 50, newest first: `more` says
+    there were others."""
+    try:
+        me = client.current_user.me().id
+        if not me:  # without it the filter would drop away (requests leaves out a None) and read others' statements
+            say("terraform_failed_statements", ok=False, reason="this run's user ID can't be read, so query history isn't read")
+            return
+        page = client.api_client.do("GET", HISTORY, query={
+            "filter_by.user_ids": me, "filter_by.statuses": "FAILED", "filter_by.query_start_time_range.start_time_ms": since_ms,
+            "filter_by.query_start_time_range.end_time_ms": now_ms(), "max_results": 50}) or {}
+        found: list[dict] = []
+        for q in page.get("res") or []:
+            message = str(q.get("error_message") or "").strip()
+            name, cls = CREATED.match(str(q.get("query_text") or "")), ERROR_CLASS.match(message)
+            found.append({"type": q.get("statement_type"), "object": name[1] if name else None,
+                          **({"error": cls[1]} if cls else {"message": message.splitlines()[0][:200] if message else None})})
+        more = bool(page.get("has_next_page"))
+    except Exception as error:  # the class only: an SDK error's text can carry a response body
+        say("terraform_failed_statements", ok=False, reason=f"query history can't be read: {type(error).__name__}")
+        return
+    say("terraform_failed_statements", ok=True, count=len(found), statements=found, **({"more": True} if more else {}),
+        **({} if found else {"note": "none: the failure may not be a SQL statement's (the apply's tail above says), or query "
+                                     "history hasn't caught up"}))
+
+
 def catalog_access(client, catalog: str, principals: list[str], write: bool) -> bool:
     """USE_CATALOG on the adopter's catalog for each of Terraform's catalog_users, added only where it's missing and never removed:
     one PATCH whose changes only `add`. What a principal holds counts its groups and the catalog's parents (the effective-permissions
@@ -467,6 +507,8 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
       created. A replace there is this run's own partial object, which Terraform taints when a provider saved one on a failed create
       (terraform v1.17.1 node_resource_apply_instance.go:293-338): nothing that existed before the run can be deleted. A retry plan with
       nothing to create applies nothing;
+    - **a failed apply's errors from the warehouse:** after each apply Terraform ran and that failed, cap-ci's FAILED statements
+      since it started, from query history, with their error class (gap 82: the provider shows none);
     - **then the plan must show no changes** (`plan -detailed-exitcode` exits 0), whatever happened before, a run with nothing to
       create included.
     - **a coding-agent config already published** and not in state is imported first (docs/quickstart.md step 4's import), and its
@@ -556,10 +598,14 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
             changes=sorted(f"{kind} {address}" for address, kind in changes.items() if kind))
         return changes
 
+    applied_at: dict[str, int] = {}  # each apply Terraform ran: its start, in ms, for the query history read after a failed one
+
     def apply(step: str, out_file: Path) -> bool:
+        started = now_ms()
         done = tf("apply", ["terraform", "apply", "-input=false", "-no-color", "-lock-timeout=120s", str(out_file)])
-        if done is None:
+        if done is None:  # no Lakebase credential: Terraform never ran, so there's nothing in query history to read
             return False
+        applied_at[step] = started
         rc, out, err, secrets = done
         say(f"terraform_{step}", ok=rc == 0, **({} if rc == 0 else {"rc": rc, "tail": scrub(out + err, secrets)[-30:]}))
         return rc == 0
@@ -715,6 +761,8 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
     if not creates and not replaced and not forgets:
         say("terraform_apply", ok=True, skipped="nothing to create")
     elif not apply("apply", plan_file):
+        if "apply" in applied_at:
+            failed_statements(client, applied_at["apply"])
         retry_file = work / "tfplan-retry"
         if plan("retry_plan", retry_file) is None:
             return False
@@ -730,6 +778,8 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         retry = sorted(f"{kind} {address}" for address, kind in again.items() if kind in ("create", "replace", "update", "forget"))
         say("terraform_retry", changes=retry)
         if retry and not apply("retry_apply", retry_file):
+            if "retry_apply" in applied_at:
+                failed_statements(client, applied_at["retry_apply"])
             return False
     rc = plan("final_plan", None)
     if rc is None:
CAP_KIT_ORACLE_PATCH_EOF
