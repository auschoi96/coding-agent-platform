#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index e1a13cc..1cbd5db 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -105,6 +105,7 @@ NO_RECORD = "no install record at"  # install_of's reason when there's none: the
 INSTALL_RECORD_FIELDS = {"environment", "release", "commit", "status", "started_at", "finished_at"}
 REOPENED, REOPEN_ENTRY = "reopened_from", {"release", "commit", "at", "by"}
 TF_APPLY = "terraform_apply_started_at"  # cap-deploy's: null until its first Terraform apply, absent in older records; reopen keeps it
+OWN_CONFIG = "published: this install's, unless someone has published another since"  # pre-flight 6 on a re-run (4a)
 SERVICE_PRINCIPALS = ["cap-ci", "cap-probe", "cap-eval", "cap-trial"]
 CI_CATALOG_GRANTS = ["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"]  # dev's, read 2026-11-22
 RUN_AS_ROLE = "roles/servicePrincipal.user"
@@ -994,7 +995,8 @@ def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: d
     block, and the doc's table says so: check 3 doesn't count this notebook's own cap_ops and cap_secrets, which must exist before the
     release can be uploaded, nor, on a re-run, bundles/core's schemas when cap-ci owns them and this environment's install record (at
     record_at) exists; and checks 8 and 14 read cap-ci's own access once the record names it (account users' before then, as
-    the block does), so a grant made to cap-ci shows. Checks 8, 14 and 15 ask for SELECT, as the block does; step1_access grants
+    the block does), so a grant made to cap-ci shows; and check 6 reads a published config as this install's once this
+    environment's record says its install finished. Checks 8, 14 and 15 ask for SELECT, as the block does; step1_access grants
     quickstart step 1's fuller list."""
     found: dict[int, str] = {}
 
@@ -1078,9 +1080,22 @@ def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: d
 
     answer(6, "Unity Gateway API answers", lambda: sum(1 for _ in client.ai_gateway.list_model_services(
         parent=f"schemas/{catalog}.information_schema")))
-    answer(6, "coding-agent config", lambda: "published: step 4 replaces it" if (client.api_client.do(
-        "GET", "/api/ai-gateway/v2/coding-agent-configs") or {}).get("coding_agent_configs") else "none published",
-        lambda a: a == "none published", "INFO")
+    def published_config():
+        """The block's answer, except after this environment's finished install (clean room 4a: "save it first" misled there). A
+        finished install's final plan had no changes, so the kit's config was the published one then. terraform_apply_started_at
+        alone isn't enough: it's written before the apply, and a failed one leaves someone else's config imported but not replaced.
+        Anyone may have published another since, which the record can't show: the line says so."""
+        if not (client.api_client.do("GET", "/api/ai-gateway/v2/coding-agent-configs") or {}).get("coding_agent_configs"):
+            return "none published"
+        record, why = install_of(client, record_at, env) if ci_app and record_at else (None, "")
+        if record and not cap_deploys_record(record):
+            why = f"{record_at} isn't a record cap-deploy reads"
+        elif record and record["status"] == "finished":
+            return f"{OWN_CONFIG} (its record {record_at}: release {record['release'][:12]}, finished {record['finished_at']})"
+        elif record:
+            why = f"its record {record_at}: release {record['release'][:12]}, {record['status']}, not a finished install"
+        return "published: step 4 replaces it" + (f" ({why})" if why and not why.startswith(NO_RECORD) else "")
+    answer(6, "coding-agent config", published_config, lambda a: a == "none published" or a.startswith(OWN_CONFIG), "INFO")
     answer(7, "Lakebase projects", lambda: [p.name for p in client.postgres.list_projects()])
     for s in SYSTEM_SCHEMAS:
         answer(8, f"{s} readable by {who}", lambda s=s: not lacks(client, "schema", s, reader, ["SELECT"]), bool)
CAP_KIT_ORACLE_PATCH_EOF
