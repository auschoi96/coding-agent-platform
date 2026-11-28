#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index c11c548..42c84bc 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -129,6 +129,7 @@ MANIFEST = "MANIFEST"
 VERIFIER = "evals/harbor/build_wheel.py"  # the release's own verifier: it runs only once the anchor vouches for its bytes
 WHEEL_BUILDER = "ops/build_ops_wheel.py"
 NOTEBOOK = "ops/bootstrap.py"
+CELL = "# COMMAND " + "-" * 10  # Databricks notebook source's cell separator line
 LARGEST_MANIFEST = 16 << 20
 COMMENT = "Coding-agent platform kit: releases and install values, written by the bootstrap notebook as the workspace admin"
 
@@ -285,9 +286,28 @@ def wheel_content(wheel: Path) -> str:
 def same_notebook(source: str, kit: Path) -> bool:
     """Whether this notebook is the release's ops/bootstrap.py. A check against mistakes (a notebook imported from another release),
     not a security check: whoever could change this notebook could change this check too, so the root of trust is where the admin
-    downloaded it from. The Workspace export of an imported notebook may differ in line endings and the last newline."""
+    downloaded it from. The Workspace export of an imported notebook may differ in line endings and the last newline, and an import in
+    the UI makes two changes of its own (clean room 4a): an environment block (`# /// script` to `# ///`) after the first line, and a
+    `# MAGIC %python` cell made a plain cell. Both are undone before comparing, and nothing else is."""
     def plain(text: str) -> str:
-        return text.replace("\r\n", "\n").rstrip("\n")
+        lines = text.replace("\r\n", "\n").rstrip("\n").split("\n")
+        if len(lines) > 1 and lines[1] == "# /// script" and "# ///" in lines[2:]:
+            end = lines.index("# ///", 2)
+            inside = lines[2:end]  # only the two lines the UI writes: anything else (dependencies, say) stays, and is compared
+            if len(inside) == 2 and inside[0] == "# [tool.databricks.environment]" and re.fullmatch(r'# environment_version = "[0-9]+"',
+                                                                                                    inside[1]):
+                del lines[1:end + 1]
+        cells, cell = [], []
+        for line in lines + [CELL]:
+            if line != CELL:
+                cell.append(line)
+                continue
+            body = [c for c in cell if c != ""]
+            if body and body[0] == "# MAGIC %python":
+                cell = [c[len("# MAGIC "):] if c.startswith("# MAGIC ") else "" if c == "# MAGIC" else c for c in cell if c != "# MAGIC %python"]
+            cells.append("\n".join(cell).strip("\n"))
+            cell = []
+        return f"\n{CELL}\n".join(cells)
 
     return plain(source) == plain((kit / NOTEBOOK).read_text())
 
@@ -1703,7 +1723,10 @@ def own_source(dbutils, client) -> str | None:
 if "dbutils" in globals():
     from databricks.sdk import WorkspaceClient
 
-    make_widgets(globals()["dbutils"], WorkspaceClient())
+    try:
+        make_widgets(globals()["dbutils"], WorkspaceClient())
+    except Exception as error:  # only its class, stricter than main (which shows a Databricks error's first line): its text can carry a response body
+        print(f"STOP     widgets: {type(error).__name__}; main's cell makes them again, and stops the same way if that fails")
 
 # COMMAND ----------
 
CAP_KIT_ORACLE_PATCH_EOF
