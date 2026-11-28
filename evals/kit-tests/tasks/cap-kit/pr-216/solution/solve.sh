#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 2471e88..c11c548 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -5,6 +5,7 @@
 # MAGIC Run this as a workspace admin, on serverless. Import it from the kit release you downloaded from the release page: it's
 # MAGIC `ops/bootstrap.py` in `cap-kit-<sha12>.zip`.
 # MAGIC
+# MAGIC 0. **Run all** once. The widgets appear at the top, with **mode** `check`, which only reads.
 # MAGIC 1. Run it with **mode** `prepare`. It creates the volume `<catalog>.cap_ops.releases`, which only you write to.
 # MAGIC 2. Upload the release zip to that volume: Catalog Explorer, the volume, **Upload to this volume**.
 # MAGIC 3. Type the release's **anchor** and run `prepare` again. The anchor is the SHA-256 in `cap-kit-<sha12>.manifest.sha256` on the
@@ -1613,6 +1614,21 @@ def show(rows: list) -> None:
             print(f"{'':9}-> {row['fix']}")
 
 
+def make_widgets(dbutils, client) -> None:
+    """Every widget the notebook reads. The widgets cell calls it, so the bar shows them on the first Run all, and main calls it again,
+    which changes nothing once they exist."""
+    dbutils.widgets.dropdown("mode", "check", MODES, "Mode")
+    dbutils.widgets.text("catalog", client.metastores.current().default_catalog_name or "", "Kit catalog")
+    dbutils.widgets.text("release", "", "Release anchor (the SHA-256 on the release page)")
+    dbutils.widgets.text("env", "prod", "Environment name")
+    dbutils.widgets.text("account", "", "Account ID (only if the notebook asks)")
+    dbutils.widgets.text("adopt", "", "Adopt these existing SPs (application IDs, comma-separated)")
+    dbutils.widgets.text("warehouse", "", "SQL warehouse ID for the kit's views and alerts")
+    dbutils.widgets.text("developers", "", "Developers: an account group or a user (default: you)")
+    dbutils.widgets.text("trace_table", "", "Trace table the kit's views read (catalog.schema.table)")
+    dbutils.widgets.text("confirm", "", "Type the word prepare, reopen or remove shows, to accept what it lists")
+
+
 def main(dbutils, client, volumes: Path = Path("/Volumes"), own_source=lambda: None, token_check=None, now=None, clock=time.monotonic,
          sleep=time.sleep) -> dict:
     rows: list = []
@@ -1620,16 +1636,7 @@ def main(dbutils, client, volumes: Path = Path("/Volumes"), own_source=lambda: N
               "python": sys.version.split()[0], "zlib": zlib.ZLIB_RUNTIME_VERSION}
     try:
         me = client.current_user.me()
-        dbutils.widgets.dropdown("mode", "check", MODES, "Mode")
-        dbutils.widgets.text("catalog", client.metastores.current().default_catalog_name or "", "Kit catalog")
-        dbutils.widgets.text("release", "", "Release anchor (the SHA-256 on the release page)")
-        dbutils.widgets.text("env", "prod", "Environment name")
-        dbutils.widgets.text("account", "", "Account ID (only if the notebook asks)")
-        dbutils.widgets.text("adopt", "", "Adopt these existing SPs (application IDs, comma-separated)")
-        dbutils.widgets.text("warehouse", "", "SQL warehouse ID for the kit's views and alerts")
-        dbutils.widgets.text("developers", "", "Developers: an account group or a user (default: you)")
-        dbutils.widgets.text("trace_table", "", "Trace table the kit's views read (catalog.schema.table)")
-        dbutils.widgets.text("confirm", "", "Type the word prepare, reopen or remove shows, to accept what it lists")
+        make_widgets(dbutils, client)
         widgets = {k: dbutils.widgets.get(k).strip() for k in ("mode", "catalog", "release", "env", "account", "adopt", "warehouse",
                                                                "developers", "trace_table", "confirm")}
         mode = widgets["mode"]
@@ -1688,10 +1695,24 @@ def own_source(dbutils, client) -> str | None:
 
 # COMMAND ----------
 
-if __name__ == "__main__":  # the notebook only: the tests import this file as a module
+# The widgets, in a cell of their own, made with the notebook's own dbutils: the bar shows them on the first Run all, and main reads
+# these same ones. In clean room 4a, run interactively on serverless, widgets made only inside main's cell never reached the bar.
+# Not proved which cause it was, and this covers both: that cell ends with dbutils.notebook.exit, and it took dbutils from
+# databricks.sdk.runtime, whose fallback (RemoteDbUtils, on any error building the notebook's namespace) has widgets that never
+# reach the bar and read only their defaults. Run as jobs, as the v4 proofs were, it didn't fall back.
+if "dbutils" in globals():
+    from databricks.sdk import WorkspaceClient
+
+    make_widgets(globals()["dbutils"], WorkspaceClient())
+
+# COMMAND ----------
+
+# The notebook's own dbutils, which only a notebook defines (the tests import this file as a module, without it), not
+# databricks.sdk.runtime's (see the widgets cell), so main reads the widgets the bar shows.
+if "dbutils" in globals():
     from databricks.sdk import WorkspaceClient
-    from databricks.sdk.runtime import dbutils
 
+    notebook_dbutils = globals()["dbutils"]
     workspace = WorkspaceClient()
-    outcome = main(dbutils, workspace, own_source=lambda: own_source(dbutils, workspace))
-    dbutils.notebook.exit(json.dumps(outcome))
+    outcome = main(notebook_dbutils, workspace, own_source=lambda: own_source(notebook_dbutils, workspace))
+    notebook_dbutils.notebook.exit(json.dumps(outcome))
CAP_KIT_ORACLE_PATCH_EOF
