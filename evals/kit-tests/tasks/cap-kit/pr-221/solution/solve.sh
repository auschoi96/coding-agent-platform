#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 42c84bc..884911f 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -86,11 +86,13 @@ from databricks.sdk.core import Config
 from databricks.sdk.errors import Aborted, DatabricksError, NotFound, PermissionDenied, ResourceConflict
 from databricks.sdk.service.catalog import Secret, VolumeType
 from databricks.sdk.service.iam import GrantRule, Patch, PatchOp, PatchSchema, RuleSetUpdateRequest
+from databricks.sdk.service.sql import StatementParameterListItem
 from databricks.sdk.service.workspace import ExportFormat, ImportFormat
 from google.protobuf.timestamp_pb2 import Timestamp
 
 SCHEMA, VOLUME = "cap_ops", "releases"
 SECRETS, TRIAL_SECRET = "cap_secrets", "cap_trial_oauth"
+EXPIRY_TABLE = "cap_obs.secret_expiry"  # Terraform's (command_center.tf); the admin appends to it as a secret_recorder
 # bundles/core/resources/schemas.yml's schemas, and cap-deploy's install record under the kit folder (ops/cap_kit_ops/deploy.py RECORD),
 # which cap-deploy writes before its first stage: on a re-run, pre-flight check 3 doesn't count the install's own. Tests keep both equal.
 KIT_SCHEMAS = ("cap_gateway", "cap_obs", "cap_traces", "cap_skills_beta", "cap_skills_stable", "cap_evals", "cap_images")
@@ -555,11 +557,12 @@ def grant(client, securable: str, full_name: str, principal: str, who: str, want
     step(rows, label, "DONE", f"{who}: granted {', '.join(missing)} on {full_name}")
 
 
-def trial_secret(client, catalog: str, trial: dict, write: bool, rows: list, token_check, now: datetime) -> bool:
+def trial_secret(client, catalog: str, trial: dict, write: bool, rows: list, token_check, now: datetime) -> dict | None:
     """cap-trial's OAuth secret, minted straight into <catalog>.cap_secrets.cap_trial_oauth: its value is in this function's locals
     and the one create_secret call, never in a row, the output or the result. The SP secret's ID and expiry go in the UC secret's
     comment. A secret already there is kept while it's live: the comment's SP secret ID must be among cap-trial's secrets, more than
-    SECRET_WARN_DAYS from expiry; otherwise a FIX row (rotation is a later cell), never a silent skip. True if the secret exists."""
+    SECRET_WARN_DAYS from expiry; otherwise a FIX row (rotation is a later cell), never a silent skip. If the secret exists, its SP
+    secret's ID and expiry (each None when the comment names none of cap-trial's), for secret_expiry; else None."""
     full = f"{catalog}.{SECRETS}.{TRIAL_SECRET}"
     proxy = client.service_principal_secrets_proxy
     try:
@@ -572,7 +575,7 @@ def trial_secret(client, catalog: str, trial: dict, write: bool, rows: list, tok
         if not named or named[1] not in live:
             step(rows, "secret", "FIX", f"{full} exists, and cap-trial has no SP secret its comment names",
                  "Rotate it: delete the UC secret, then run prepare again, which mints a new one.")
-            return True
+            return {"secret_id": None, "expire_time": None}
         expires = instant(live[named[1]])
         left = expires - now
         if left <= timedelta(0):
@@ -583,10 +586,10 @@ def trial_secret(client, catalog: str, trial: dict, write: bool, rows: list, tok
                  "Rotate it before then: delete the UC secret, then run prepare again, which mints a new one.")
         else:
             step(rows, "secret", "ALREADY", f"{full}, expires {expires:%Y-%m-%d %H:%M}Z")
-        return True
+        return {"secret_id": named[1], "expire_time": f"{expires:%Y-%m-%dT%H:%M:%SZ}"}
     if not write:
         step(rows, "secret", "TODO", f"{full} doesn't exist yet", "Run with mode prepare: it mints cap-trial's secret into it.")
-        return False
+        return None
     before = {s.id for s in proxy.list(trial["id"])}
     created = None
     try:
@@ -613,7 +616,69 @@ def trial_secret(client, catalog: str, trial: dict, write: bool, rows: list, tok
         raise Stop(f"minting or storing cap-trial's new secret failed ({why}); {len(new)} minted SP secret(s) deleted again: run "
                    "prepare again") from None
     step(rows, "secret", "DONE", f"minted cap-trial's secret into {full}, expires {created.expire_time} (its value is shown nowhere)")
-    return True
+    return {"secret_id": created.id, "expire_time": f"{instant(created.expire_time):%Y-%m-%dT%H:%M:%SZ}"}
+
+
+def run_sql(client, warehouse: str, statement: str, params: dict, sleep=time.sleep) -> list:
+    """One statement on the admin's warehouse, its values as named parameters, waited for (a stopped warehouse starts first): its
+    rows. A failure stops the run with the state and the error's first line (the statement holds no value, only parameter names)."""
+    reply = client.statement_execution.execute_statement(
+        statement=statement, warehouse_id=warehouse, wait_timeout="50s",
+        parameters=[StatementParameterListItem(name=k, value=v, type="STRING") for k, v in params.items()])
+    def state_of(reply):
+        return reply.status.state.value if reply.status and reply.status.state else None
+
+    for _ in range(30):  # up to 5 more minutes for a warehouse that's still starting
+        if state_of(reply) not in ("PENDING", "RUNNING"):
+            break
+        sleep(10)
+        reply = client.statement_execution.get_statement(reply.statement_id)
+    state = state_of(reply)
+    if state in ("PENDING", "RUNNING"):
+        client.statement_execution.cancel_execution(reply.statement_id)
+        raise Stop(f"a statement on warehouse {warehouse} was still {state} after 6 min, and is cancelled")
+    if state != "SUCCEEDED":
+        error = ((reply.status.error.message if reply.status and reply.status.error else None) or "").splitlines()[:1]
+        raise Stop(f"a statement on warehouse {warehouse} ended {state}" + (f": {error[0][:300]}" if error else ""))
+    return (reply.result.data_array if reply.result else None) or []
+
+
+def secret_expiry(client, catalog: str, warehouse: str, trial: dict, secret: dict | None, rows: list, sleep=time.sleep) -> None:
+    """cap-trial's secret's expiry in <catalog>.cap_obs.secret_expiry, where the command center warns before it runs out (clean room
+    4a: nothing recorded the bootstrap's mint). The admin is in secret_recorders, which Terraform grants MODIFY there; cap-ci can't list
+    an SP's secrets, which only its manager may. Only prepare and install's end call it (check, reopen and remove run no SQL). The
+    table is Terraform's, made at install: until then this only says so. One row per SP secret, from what trial_secret read: the table
+    is append-only, so a secret already there is ALREADY. It never stops a run: a failure is a FIX row, and the next prepare tries
+    again."""
+    full = f"{catalog}.{EXPIRY_TABLE}"
+    if not secret or not secret.get("secret_id"):
+        return  # no secret, or one its row already says to rotate
+    which = f"cap-trial's secret {secret['secret_id']}, expires {secret['expire_time']}"
+    table = "`" + catalog.replace("`", "``") + f"`.{EXPIRY_TABLE}"  # IDENTIFIER's string: the catalog quoted, whatever its name
+    try:
+        if not client.tables.exists(full).table_exists:
+            step(rows, "secret expiry", "INFO", f"{full} doesn't exist yet: install records {which} there once Terraform makes it")
+            return
+        found = run_sql(client, warehouse, "SELECT count(*) FROM IDENTIFIER(:tbl) WHERE secret_id = :secret_id",
+                        {"tbl": table, "secret_id": secret["secret_id"]}, sleep)
+        if found and int(found[0][0]) > 0:
+            step(rows, "secret expiry", "ALREADY", f"{which}, in {full}")
+            return
+        run_sql(client, warehouse, "INSERT INTO IDENTIFIER(:tbl) (checked_at, principal_name, application_id, secret_id, expire_time) "
+                "VALUES (current_timestamp(), 'cap-trial', :application_id, :secret_id, CAST(:expire_time AS TIMESTAMP))",
+                {"tbl": table, "application_id": trial["application_id"], "secret_id": secret["secret_id"],
+                 "expire_time": secret["expire_time"]}, sleep)
+    except Stop as stopped:
+        why = str(stopped)
+    except DatabricksError as error:  # its class and first line, as main shows one
+        why = f"{type(error).__name__}: {(str(error).splitlines() or [''])[0][:300]}"
+    except Exception as error:  # anything else (a network error, say): its class only, as main shows one
+        why = type(error).__name__
+    else:
+        step(rows, "secret expiry", "DONE", f"recorded {which}, in {full}, where the command center warns before it runs out")
+        return
+    step(rows, "secret expiry", "FIX", f"couldn't record {which} in {full} ({why})",
+         "Run prepare again once that's fixed: it records it. The command center can't warn before it runs out until then.")
 
 
 def identities(client, me, write: bool, catalog: str, env: str, typed_account: str, adopt: set[str], inbox: Path, token_check,
@@ -644,6 +709,7 @@ def identities(client, me, write: bool, catalog: str, env: str, typed_account: s
     grant(client, "catalog", catalog, ci["application_id"], "cap-ci", CI_CATALOG_GRANTS, write, rows)
     if admin_schema(client, catalog, SECRETS, me.user_name, write, rows, "secrets schema"):
         secret = trial_secret(client, catalog, sps["cap-trial"], write, rows, token_check, now)
+        result["trial_secret"] = secret
         grant(client, "schema", f"{catalog}.{SECRETS}", sps["cap-eval"]["application_id"], "cap-eval", ["USE_SCHEMA"], write, rows)
         if secret:
             grant(client, "secret", f"{catalog}.{SECRETS}.{TRIAL_SECRET}", sps["cap-eval"]["application_id"], "cap-eval",
@@ -757,6 +823,7 @@ def env_inputs(client, me, write: bool, catalog: str, env: str, record: dict, wi
         client.warehouses.get(warehouse)
     except DatabricksError:
         raise Stop(f"there's no SQL warehouse {warehouse!r} you can use: type one in the warehouse widget") from None
+    result["warehouse"] = warehouse
     trace = widgets["trace_table"]
     workspace_id = str(client.get_workspace_id())
     host = client.config.host.rstrip("/")
@@ -1156,6 +1223,9 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
             waiting = step1_access(client, me, write, catalog, record["service_principals"]["cap-ci"]["application_id"], trace,
                                    widgets["confirm"], word, rows)
             env_inputs(client, me, write, catalog, env, record, widgets, checked["kit"], inbox, rows, result, waiting, word)
+            if write:  # prepare; install records it at its end. check, reopen and remove run no SQL
+                secret_expiry(client, catalog, result["warehouse"], record["service_principals"]["cap-trial"],
+                              result.get("trial_secret"), rows)
 
 
 def deploy_job(catalog: str, anchor: str, env: str, ci_app: str, zip_name: str, wheel_name: str) -> dict:
@@ -1281,6 +1351,9 @@ def install_job(client, me, catalog: str, env: str, inbox: Path, rows: list, res
     if recorded != "OK":  # the run succeeded, but the install record doesn't say this release's install is finished
         raise Stop(f"cap-deploy's run {result['deploy_run']} succeeded, and the install record isn't this release's, finished: the row "
                    "above says why")
+    trial = (((result.get("identities") or {}).get("service_principals") or {}).get("cap-trial")) or {}
+    if result.get("warehouse") and trial.get("application_id"):  # Terraform has made the table by now
+        secret_expiry(client, catalog, result["warehouse"], trial, result.get("trial_secret"), rows, sleep)
 
 
 def run_state(run: dict) -> tuple[str, str | None]:
CAP_KIT_ORACLE_PATCH_EOF
