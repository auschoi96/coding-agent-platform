#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 884911f..5e731eb 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -5,7 +5,8 @@
 # MAGIC Run this as a workspace admin, on serverless. Import it from the kit release you downloaded from the release page: it's
 # MAGIC `ops/bootstrap.py` in `cap-kit-<sha12>.zip`.
 # MAGIC
-# MAGIC 0. **Run all** once. The widgets appear at the top, with **mode** `check`, which only reads.
+# MAGIC 0. **Run all** once. The widgets appear at the top, with **mode** `check`, which only reads. Importing a new release's notebook
+# MAGIC    over this one resets them: type them again.
 # MAGIC 1. Run it with **mode** `prepare`. It creates the volume `<catalog>.cap_ops.releases`, which only you write to.
 # MAGIC 2. Upload the release zip to that volume: Catalog Explorer, the volume, **Upload to this volume**.
 # MAGIC 3. Type the release's **anchor** and run `prepare` again. The anchor is the SHA-256 in `cap-kit-<sha12>.manifest.sha256` on the
@@ -806,6 +807,21 @@ def traced_table(client, workspace_id: str) -> tuple[str | None, str]:
     return f"{c.get('catalog_name')}.{c.get('schema_name')}.{c.get('table_name_prefix')}_otel_spans", ""
 
 
+def typed_warehouse(client, widgets: dict) -> str:
+    """The SQL warehouse typed in its widget (never defaulted), and one this admin can use. prepare checks it before its first write
+    past the volume (clean room 4a: a missing one stopped the run only after the SPs, grants and secret were made), and the inputs
+    step again."""
+    warehouse = widgets["warehouse"]
+    if not warehouse:
+        seen = ", ".join(f"{w.name} ({w.id})" for w in client.warehouses.list()) or "none you can see"
+        raise Stop(f"type the SQL warehouse the kit's views and alerts use in the warehouse widget (yours: {seen})")
+    try:
+        client.warehouses.get(warehouse)
+    except DatabricksError:
+        raise Stop(f"there's no SQL warehouse {warehouse!r} you can use: type one in the warehouse widget") from None
+    return warehouse
+
+
 def env_inputs(client, me, write: bool, catalog: str, env: str, record: dict, widgets: dict, kit: Path, inbox: Path, rows: list,
                result: dict, waiting: list[str], word: str) -> None:
     """PR-4a-3: releases/config/<env>/, the four files cap-deploy's --config takes. A file already there is never overwritten: one
@@ -815,14 +831,7 @@ def env_inputs(client, me, write: bool, catalog: str, env: str, record: dict, wi
     catalog, even when cap-ci can already read it. That one stop also lists what else waits for the word (step1_access's grants),
     before any input is written."""
     sps = record["service_principals"]
-    warehouse = widgets["warehouse"]
-    if not warehouse:
-        seen = ", ".join(f"{w.name} ({w.id})" for w in client.warehouses.list()) or "none you can see"
-        raise Stop(f"type the SQL warehouse the kit's views and alerts use in the warehouse widget (yours: {seen})")
-    try:
-        client.warehouses.get(warehouse)
-    except DatabricksError:
-        raise Stop(f"there's no SQL warehouse {warehouse!r} you can use: type one in the warehouse widget") from None
+    warehouse = typed_warehouse(client, widgets)
     result["warehouse"] = warehouse
     trace = widgets["trace_table"]
     workspace_id = str(client.get_workspace_id())
@@ -1181,8 +1190,12 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
              "and run again.")
         return
     if not SHA256.fullmatch(anchor):
-        raise Stop(f"{anchor!r} isn't an anchor: it's the 64 lowercase hex characters in cap-kit-<sha12>.manifest.sha256 on the "
-                   "release page")
+        core = re.search(r"[0-9a-f]{64}", anchor)
+        around = (anchor[:core.start()], anchor[core.end():]) if core and len(anchor) > 64 else None
+        stray = "" if around is None else f": it's {len(anchor)} characters, not 64" if re.search("[0-9a-f]", "".join(around)) else \
+            f": it has {around[0]!r} before it and {around[1]!r} after it"  # a hex stray can't be placed, so only the count
+        raise Stop(f"{anchor!r} isn't an anchor{stray}: it's the 64 lowercase hex characters in cap-kit-<sha12>.manifest.sha256 on the "
+                   "release page, and nothing else")
     found = find_release(inbox, anchor)
     if found is None:
         names = [p.name for p in uploads(inbox)]
@@ -1217,6 +1230,8 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
             step(rows, "store", outcome, str(folder / name) + (f" (its RECORD's SHA-256: {content})" if name == wheel.name else ""),
                  "Run with mode prepare to store it." if outcome == "TODO" else "")
         adopt = {a.strip() for a in widgets["adopt"].split(",") if a.strip()}
+        if write:  # the inputs need it: stop before the identities are made, not after
+            typed_warehouse(client, widgets)
         record = identities(client, me, write, catalog, env, widgets["account"], adopt, inbox, token_check, now, rows, result)
         if record is not None:
             word = confirm_word(anchor, env, catalog, trace)
CAP_KIT_ORACLE_PATCH_EOF
