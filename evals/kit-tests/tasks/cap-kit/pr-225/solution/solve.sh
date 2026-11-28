#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 5e731eb..e1a13cc 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -93,6 +93,7 @@ from google.protobuf.timestamp_pb2 import Timestamp
 
 SCHEMA, VOLUME = "cap_ops", "releases"
 SECRETS, TRIAL_SECRET = "cap_secrets", "cap_trial_oauth"
+CLIENTS_INSTALLER = "cap_gateway/clients/clients/install.sh"  # Terraform publishes it (clients.tf)
 EXPIRY_TABLE = "cap_obs.secret_expiry"  # Terraform's (command_center.tf); the admin appends to it as a secret_recorder
 # bundles/core/resources/schemas.yml's schemas, and cap-deploy's install record under the kit folder (ops/cap_kit_ops/deploy.py RECORD),
 # which cap-deploy writes before its first stage: on a re-run, pre-flight check 3 doesn't count the install's own. Tests keep both equal.
@@ -807,6 +808,36 @@ def traced_table(client, workspace_id: str) -> tuple[str | None, str]:
     return f"{c.get('catalog_name')}.{c.get('schema_name')}.{c.get('table_name_prefix')}_otel_spans", ""
 
 
+def developer_pages(kit: Path, host: str, catalog: str, env: str) -> dict:
+    """What the admin sends developers (clean room 4a: workspace mode made no developer page): the release's docs/developers.md with
+    quickstart step 8's three values filled in, as its sed does (<workspace URL>, <catalog>, <env>), and docs/developer-machine.md,
+    which has none. Rendered while the release is checked; install writes them once the installer they point at is published."""
+    page = (kit / "docs" / "developers.md").read_text()
+    page = page.replace("<workspace URL>", host).replace("<catalog>", catalog).replace("<env>", env)
+    return {"host": host, "pages": {f"developers-{env}.md": page,
+                                     f"developer-machine-{env}.md": (kit / "docs" / "developer-machine.md").read_text()}}
+
+
+def write_developer_pages(inbox: Path, rendered: dict, catalog: str, rows: list) -> None:
+    """install's last row: the pages in releases/developers/ (not config/<env>/, which cap-deploy takes as its inputs and nothing else),
+    one pair per environment, rewritten each install, so they're this release's. Developers can't read the volume: the admin downloads
+    and sends them. A failed write is a FIX row: the install itself finished."""
+    folder = inbox / "developers"
+    try:
+        folder.mkdir(exist_ok=True)
+        for name, text in rendered["pages"].items():
+            (folder / name).write_text(text)
+    except OSError as error:
+        step(rows, "developer page", "FIX", f"couldn't write the developer pages to {folder} ({type(error).__name__}: {error})",
+             "Run install again once that's fixed: it writes them.")
+        return
+    page, machine = sorted(rendered["pages"], key=lambda name: not name.startswith("developers-"))
+    step(rows, "developer page", "INFO", f"send developers {folder / page} and {folder / machine} (download them from the volume): "
+         "they install Claude Code and Codex from this environment",
+         f"Their two commands: databricks auth login --host {rendered['host']} --profile coding-agents, then the installer from "
+         f"/Volumes/{catalog}/{CLIENTS_INSTALLER}, as the page says.")
+
+
 def typed_warehouse(client, widgets: dict) -> str:
     """The SQL warehouse typed in its widget (never defaulted), and one this admin can use. prepare checks it before its first write
     past the volume (clean room 4a: a missing one stopped the run only after the SPs, grants and secret were made), and the inputs
@@ -1238,6 +1269,7 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
             waiting = step1_access(client, me, write, catalog, record["service_principals"]["cap-ci"]["application_id"], trace,
                                    widgets["confirm"], word, rows)
             env_inputs(client, me, write, catalog, env, record, widgets, checked["kit"], inbox, rows, result, waiting, word)
+            result["developer_pages"] = developer_pages(checked["kit"], client.config.host.rstrip("/"), catalog, env)
             if write:  # prepare; install records it at its end. check, reopen and remove run no SQL
                 secret_expiry(client, catalog, result["warehouse"], record["service_principals"]["cap-trial"],
                               result.get("trial_secret"), rows)
@@ -1369,6 +1401,8 @@ def install_job(client, me, catalog: str, env: str, inbox: Path, rows: list, res
     trial = (((result.get("identities") or {}).get("service_principals") or {}).get("cap-trial")) or {}
     if result.get("warehouse") and trial.get("application_id"):  # Terraform has made the table by now
         secret_expiry(client, catalog, result["warehouse"], trial, result.get("trial_secret"), rows, sleep)
+    if result.get("developer_pages"):
+        write_developer_pages(inbox, result.pop("developer_pages"), catalog, rows)
 
 
 def run_state(run: dict) -> tuple[str, str | None]:
@@ -1772,6 +1806,7 @@ def main(dbutils, client, volumes: Path = Path("/Volumes"), own_source=lambda: N
         step(rows, "stopped", "STOP", f"an unexpected {type(error).__name__} stopped the notebook")
     finally:
         show(rows)  # on every path: what was done, then why it stopped
+    result.pop("developer_pages", None)  # the pages themselves stay out of the exit value: install wrote them, or nothing does
     return result
 
 
CAP_KIT_ORACLE_PATCH_EOF
