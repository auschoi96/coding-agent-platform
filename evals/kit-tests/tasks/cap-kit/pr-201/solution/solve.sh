#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index ad0b353..691747b 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -28,6 +28,9 @@
 # MAGIC   `system.billing` and the trace table you type in **trace_table**, and you read `system.lakeflow`. A grant you can't make is shown
 # MAGIC   with the command for whoever can. A trace table in another catalog waits for **confirm**: the kit's views copy its prompts and
 # MAGIC   replies (this workspace's requests only) into views others read.
+# MAGIC - **confirm** takes the word prepare shows you, such as `accept 1a2b3c4d5e6f for prod`, which names what it accepts: the release,
+# MAGIC   the environment and a trace table outside the kit's catalog. Widgets keep their values between runs, so a `yes`, or a word
+# MAGIC   for another release or table, accepts nothing.
 # MAGIC - **The environment's inputs** in `releases/config/<env>/`, which cap-deploy takes with `--config`.
 # MAGIC
 # MAGIC **env** names the environment (default `prod`). **account** is needed only if the notebook asks: the workspace usually says its own.
@@ -711,11 +714,13 @@ def traced_table(client, workspace_id: str) -> tuple[str | None, str]:
 
 
 def env_inputs(client, me, write: bool, catalog: str, env: str, record: dict, widgets: dict, kit: Path, inbox: Path, rows: list,
-               result: dict, waiting: list[str]) -> None:
+               result: dict, waiting: list[str], word: str) -> None:
     """PR-4a-3: releases/config/<env>/, the four files cap-deploy's --config takes. A file already there is never overwritten: one
     with the render's bytes is ALREADY, one the admin edited is KEPT. Before the coding-agent config is first written, the run stops
-    on every change the render makes to dev's (a model dropped, a default remapped), with the client pins it keeps, until confirm is
-    yes. That one stop also lists what else waits for confirm (step1_access's grants), before any input is written."""
+    on every change the render makes to dev's (a model dropped, a default remapped), with the client pins it keeps, until confirm
+    holds this run's word (confirm_word; a yes counts for nothing). So does a first kit.yaml naming a trace table outside the kit's
+    catalog, even when cap-ci can already read it. That one stop also lists what else waits for the word (step1_access's grants),
+    before any input is written."""
     sps = record["service_principals"]
     warehouse = widgets["warehouse"]
     if not warehouse:
@@ -747,24 +752,38 @@ def env_inputs(client, me, write: bool, catalog: str, env: str, record: dict, wi
          + ", ".join(f"{k} {json.dumps(x, sort_keys=True)}" for k, x in pins.items()))
     folder = inbox / "config" / env
     stored = {n: (folder / n).read_bytes() for n in INPUT_FILES if (folder / n).is_file()}
-    pending = list(waiting)  # what confirm must accept, listed in one stop before any input is written
+    pending = list(waiting)  # what the word must accept, listed in one stop before any input is written
+    typed = widgets["confirm"]
     if changes and "coding-agent-config.json" not in stored:
         listed = "; ".join(changes)
         if not write:
-            step(rows, "config changes", "INFO", f"prepare will ask you to confirm: {listed}")
-        elif widgets["confirm"] == "yes":
-            step(rows, "config changes", "OK", f"confirmed: {listed}")
+            step(rows, "config changes", "INFO", f"prepare will ask you to confirm: {listed}. To accept it, type `{word}` in confirm")
+        elif typed == word:
+            step(rows, "config changes", "OK", f"confirmed by `{word}`: {listed}")
         else:
             pending.insert(0, f"this environment's coding-agent config differs from dev's: {listed}. client.json keeps dev's pins (above)")
+    if trace and trace.split(".")[0] != catalog and "kit.yaml" not in stored and not waiting:
+        said = (f"kit.yaml would name the trace table {trace}, which is outside the kit's catalog: the kit's views copy its prompts and "
+                "replies (this workspace's requests only) into kit views others read")
+        if not write:
+            step(rows, "trace table outside", "INFO", f"prepare will ask you to confirm: {said}. To accept it, type `{word}` in confirm")
+        elif typed == word:
+            step(rows, "trace table outside", "OK", f"confirmed by `{word}`: {said}")
+        else:
+            pending.append(said)
     if pending:
-        raise Stop(". Also, ".join(pending) + ". If that's what you want, set confirm to yes and run again")
+        if typed:
+            step(rows, "confirm", "TODO", f"confirm holds `{typed}`, which isn't this run's word"
+                 + (": a yes counts for nothing, since it may be left from an earlier run" if typed == "yes" else ""))
+        raise Stop(". Also, ".join(pending) + f". If that's what you want, type `{word}` in confirm and run prepare again")
     for name in INPUT_FILES:
         path, data = folder / name, files[name]
         if name in stored:
             if stored[name] == data:
                 step(rows, f"input {name}", "ALREADY", str(path))
             else:
-                step(rows, f"input {name}", "KEPT", f"{path} isn't what this notebook renders: it was edited, and stays as it is",
+                step(rows, f"input {name}", "KEPT", f"{path} isn't what this notebook renders: it was edited, or a widget "
+                     "changed since it was written, and stays as it is",
                      "To re-render it, delete it and run prepare again.")
         elif not write:
             step(rows, f"input {name}", "TODO", f"{path} doesn't exist yet", "Run with mode prepare: it renders it.")
@@ -980,13 +999,20 @@ def grant_or_fix(client, securable: str, full_name: str, principal: str, who: st
              f"'{{\"changes\": [{{\"principal\": \"{principal}\", \"add\": {json.dumps(wanted)}}}]}}'")
 
 
-def step1_access(client, me, write: bool, catalog: str, ci_app: str, trace: str, confirm: str, rows: list) -> list[str]:
+def confirm_word(anchor: str, env: str, catalog: str, trace: str) -> str:
+    """The word confirm takes in prepare. It names what it accepts, so neither a yes nor a word left in the widget from an earlier run
+    accepts what no stop showed: the release decides the render's changes, env where they go, and a trace table outside the kit's
+    catalog is named, since cap-ci's grants on it copy its prompts and replies into kit views. Widgets only, so it holds across runs."""
+    return f"accept {anchor[:12]} for {env}" + (f" and {trace}" if trace and trace.split(".")[0] != catalog else "")
+
+
+def step1_access(client, me, write: bool, catalog: str, ci_app: str, trace: str, confirm: str, word: str, rows: list) -> list[str]:
     """Quickstart step 1's grants that a metastore admin makes (and step 6's for the admin), each only where it's needed: what the
     principal already has, through its groups or a parent, isn't granted again (pre-flight checks 8, 14 and 15).
     - cap-ci: USE_SCHEMA and SELECT on system.ai_gateway and system.billing, which the kit's T0 views read. A grant there is
       metastore-wide: cap-ci reads every workspace's rows in them, not only this one's.
     - cap-ci: SELECT on the typed trace table, with USE_CATALOG and USE_SCHEMA on its catalog and schema. The table is never
-      auto-filled. On a table in another catalog, a grant waits for confirm: the kit's views copy its prompts and replies into kit
+      auto-filled. On a table in another catalog, a grant waits for confirm's word (confirm_word): the kit's views copy its prompts and replies into kit
       views (only this workspace's requests: agent_turns joins every span to cap_obs.gateway_requests, which keeps this workspace's).
     - the admin: USE_SCHEMA and SELECT on system.lakeflow, for the command center's Job runs.
     Never system.ai (grant refuses it). Returns what still waits for confirm: intake stops on it with everything else confirm accepts,
@@ -1015,15 +1041,18 @@ def step1_access(client, me, write: bool, catalog: str, ci_app: str, trace: str,
         return bool(trace) and name.split(".")[0] == trace.split(".")[0] != catalog
     waiting = [f"{', '.join(m)} on {n}" for _, _, _, n, m, _ in todo if outside(n)]
     if waiting and not write:
-        step(rows, "trace access", "INFO", f"prepare will ask you to confirm: cap-ci gets {'; '.join(waiting)} in another catalog")
+        step(rows, "trace access", "INFO", f"prepare will ask you to confirm: cap-ci gets {'; '.join(waiting)} in another catalog. "
+             f"To accept it, type `{word}` in confirm")
     for who, principal, securable, name, missing, label in todo:
-        if write and outside(name) and confirm != "yes":
+        if write and outside(name) and confirm != word:
             step(rows, label, "TODO", f"{who} lacks {', '.join(missing)} on {name}: waits for confirm")
             continue
         grant_or_fix(client, securable, name, principal, who, missing, write, rows, label)
         if name.startswith("system.") and rows[-1]["result"] in ("TODO", "DONE"):
             rows[-1]["detail"] += " (metastore-wide: every workspace's rows in it, not only this one's)"
-    if not waiting or not write or confirm == "yes":
+        if outside(name) and rows[-1]["result"] == "DONE":
+            rows[-1]["detail"] += f" (accepted by `{word}`)"
+    if not waiting or not write or confirm == word:
         return []
     return [f"cap-ci gets {'; '.join(waiting)}: the trace table {trace} is in another catalog, and the kit's views copy that table's "
             "prompts and replies (this workspace's requests only) into kit views others read"]
@@ -1096,9 +1125,10 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
         adopt = {a.strip() for a in widgets["adopt"].split(",") if a.strip()}
         record = identities(client, me, write, catalog, env, widgets["account"], adopt, inbox, token_check, now, rows, result)
         if record is not None:
+            word = confirm_word(anchor, env, catalog, trace)
             waiting = step1_access(client, me, write, catalog, record["service_principals"]["cap-ci"]["application_id"], trace,
-                                   widgets["confirm"], rows)
-            env_inputs(client, me, write, catalog, env, record, widgets, checked["kit"], inbox, rows, result, waiting)
+                                   widgets["confirm"], word, rows)
+            env_inputs(client, me, write, catalog, env, record, widgets, checked["kit"], inbox, rows, result, waiting, word)
 
 
 def deploy_job(catalog: str, anchor: str, env: str, ci_app: str, zip_name: str, wheel_name: str) -> dict:
@@ -1395,7 +1425,7 @@ def main(dbutils, client, volumes: Path = Path("/Volumes"), own_source=lambda: N
         dbutils.widgets.text("warehouse", "", "SQL warehouse ID for the kit's views and alerts")
         dbutils.widgets.text("developers", "", "Developers: an account group or a user (default: you)")
         dbutils.widgets.text("trace_table", "", "Trace table the kit's views read (catalog.schema.table)")
-        dbutils.widgets.text("confirm", "", "Type yes, or the word reopen asks for, to accept what the notebook lists")
+        dbutils.widgets.text("confirm", "", "Type the word prepare or reopen shows, to accept what it lists")
         widgets = {k: dbutils.widgets.get(k).strip() for k in ("mode", "catalog", "release", "env", "account", "adopt", "warehouse",
                                                                "developers", "trace_table", "confirm")}
         mode = widgets["mode"]
CAP_KIT_ORACLE_PATCH_EOF
