#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 4211685..f2ec5c9 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -69,6 +69,10 @@ from google.protobuf.timestamp_pb2 import Timestamp
 
 SCHEMA, VOLUME = "cap_ops", "releases"
 SECRETS, TRIAL_SECRET = "cap_secrets", "cap_trial_oauth"
+# bundles/core/resources/schemas.yml's schemas, and cap-deploy's install record under the kit folder (ops/cap_kit_ops/deploy.py RECORD),
+# which cap-deploy writes before its first stage: on a re-run, pre-flight check 3 doesn't count the install's own. Tests keep both equal.
+KIT_SCHEMAS = ("cap_gateway", "cap_obs", "cap_traces", "cap_skills_beta", "cap_skills_stable", "cap_evals", "cap_images")
+INSTALL_RECORD = ".cap-deploy/install.json"
 SERVICE_PRINCIPALS = ["cap-ci", "cap-probe", "cap-eval", "cap-trial"]
 CI_CATALOG_GRANTS = ["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"]  # dev's, read 2026-11-22
 RUN_AS_ROLE = "roles/servicePrincipal.user"
@@ -781,11 +785,40 @@ def lacks(client, securable: str, full_name: str, principal: str, wanted: list[s
     return [] if "ALL_PRIVILEGES" in have else [p for p in wanted if p not in have]
 
 
-def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: dict, rows: list, result: dict) -> None:
+def kit_folder_of(inbox: Path, env: str, ci_app: str) -> str:
+    """The environment's kit folder: the stored kit.yaml's line (this notebook renders every string quoted), or cap-ci's home, which is
+    what it renders, when there's no stored kit.yaml yet."""
+    kit = inbox / "config" / env / "kit.yaml"
+    found = re.search(r'^kit_folder: "([^"]+)"$', kit.read_text(encoding="utf-8"), re.M) if kit.is_file() else None
+    return found[1] if found else f"/Workspace/Users/{ci_app}"
+
+
+def install_of(client, path: str, env: str) -> tuple[dict | None, str]:
+    """This environment's install record, read as you, or None and why not (an error's class only)."""
+    try:
+        content = client.workspace.export(path, format=ExportFormat.AUTO).content
+    except NotFound:
+        return None, f"no install record at {path}"
+    except DatabricksError as error:
+        return None, f"{path} can't be read ({type(error).__name__})"
+    try:
+        record = json.loads(base64.b64decode(content or "", validate=True).decode("utf-8"))
+    except ValueError:
+        return None, f"{path} isn't an install record"
+    if not isinstance(record, dict) or not isinstance(record.get("release"), str) or record.get("status") not in ("started", "finished"):
+        return None, f"{path} isn't an install record"
+    if record.get("environment") != env:
+        return None, f"{path} is environment {record.get('environment')}'s install record, not {env}'s"
+    return record, ""
+
+
+def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: dict, rows: list, result: dict, env: str = "",
+              record_at: str | None = None) -> None:
     """docs/prerequisites.md's pre-flight checks, read only: one row per line its block prints (a loop's line once per item), each
     judged as the block's jq judges it. Each check that isn't good shows the doc's own words for it, once. Where they differ from the
     block, and the doc's table says so: check 3 doesn't count this notebook's own cap_ops and cap_secrets, which must exist before the
-    release can be uploaded; and checks 8 and 14 read cap-ci's own access once the record names it (account users' before then, as
+    release can be uploaded, nor, on a re-run, bundles/core's schemas when cap-ci owns them and this environment's install record (at
+    record_at) exists; and checks 8 and 14 read cap-ci's own access once the record names it (account users' before then, as
     the block does), so a grant made to cap-ci shows. Checks 8, 14 and 15 ask for SELECT, as the block does; step1_access grants
     quickstart step 1's fuller list."""
     found: dict[int, str] = {}
@@ -795,14 +828,14 @@ def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: d
         step(rows, f"pre-flight {n}", outcome, detail, f"{table[n][1]} (Good: {table[n][0]}.)" if explain else "")
         found[n] = max(found.get(n, "OK"), outcome, key=["OK", "INFO", "FIX"].index)
 
-    def answer(n: int, what: str, ask, good=lambda a: True, otherwise="FIX") -> None:
+    def answer(n: int, what: str, ask, good=lambda a: True, otherwise="FIX", note: str = "") -> None:
         """One line of the doc's block: what ask() answers, OK when good, else otherwise. A refused call is FIX, naming the error."""
         try:
             a = ask()
         except DatabricksError as error:
             row(n, "FIX", f"{what}: {failed(error)}")
             return
-        row(n, "OK" if good(a) else otherwise, f"{what}: {json.dumps(a) if isinstance(a, (bool, list, dict)) else a}")
+        row(n, "OK" if good(a) else otherwise, f"{what}: {json.dumps(a) if isinstance(a, (bool, list, dict)) else a}{note}")
 
     who = "cap-ci" if ci_app else "account users"
     reader = ci_app or "account users"
@@ -826,11 +859,26 @@ def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: d
         c = client.catalogs.get(catalog)
         return {"owner": c.owner, "storage_root": c.storage_root, "storage_location": c.storage_location}
     answer(3, f"catalog {catalog}", catalog_storage, lambda c: bool(c["storage_root"] or c["storage_location"]))
+    installed, note = [], ""  # a re-run: bundles/core's schemas that cap-ci owns, left out when this environment's install record exists
+    if ci_app and record_at:
+        try:
+            ci_owned = sorted(s.name for s in client.schemas.list(catalog_name=catalog) if s.name in KIT_SCHEMAS and s.owner == ci_app)
+        except DatabricksError:
+            ci_owned = []  # the lines below name the error
+        if ci_owned:
+            record, why = install_of(client, record_at, env)
+            if record:
+                installed = ci_owned
+                note = (f" (left out as this install's, cap-ci's: {', '.join(ci_owned)}; its record {record_at}: release "
+                        f"{record['release'][:12]}, {record['status']})")
+            else:
+                note = f" (cap-ci's {', '.join(ci_owned)} counted: {why})"
+
     def schemas():  # besides this notebook's own: cap_ops and cap_secrets, yours (admin_schema stops on anyone else's)
         return sorted(s.name for s in client.schemas.list(catalog_name=catalog)
-                      if not (s.name in (SCHEMA, SECRETS) and s.owner == me.user_name))
+                      if not (s.name in (SCHEMA, SECRETS) and s.owner == me.user_name) and not (s.name in installed and s.owner == ci_app))
     answer(3, "schemas besides information_schema, default and the bootstrap's own",
-           lambda: [n for n in schemas() if n not in ("information_schema", "default")], lambda s: not s)
+           lambda: [n for n in schemas() if n not in ("information_schema", "default")], lambda s: not s, note=note)
     detected, _ = traced_table(client, str(client.get_workspace_id()))
     spans = [t[: -len("spans")] for t in (detected, trace) if t and t.endswith("_otel_spans")]
 
@@ -842,7 +890,7 @@ def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: d
         return sum(1 for n in names if not any(n.startswith(p) for p in spans))
     answer(3, "tables in default other than the trace table (0 expected)", default_tables, lambda n: n == 0)
     answer(3, "cap_* schemas besides the bootstrap's own (0 expected)", lambda: sum(1 for n in schemas() if n.startswith("cap_")),
-           lambda n: n == 0)
+           lambda n: n == 0, note=note)
 
     for m in MODELS:
         try:
@@ -1012,7 +1060,9 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
         else:
             step(rows, "notebook", "OK", f"this notebook is the release's {NOTEBOOK}")
         ci = read_record(inbox / "config" / env / "identities.json").get("service_principals", {}).get("cap-ci") or {}
-        preflight(client, me, catalog, trace, ci.get("application_id"), preflight_table(checked["kit"]), rows, result)
+        ci_app = ci.get("application_id")
+        record_at = f"{kit_folder_of(inbox, env, ci_app).rstrip('/')}/{INSTALL_RECORD}" if ci_app else None
+        preflight(client, me, catalog, trace, ci_app, preflight_table(checked["kit"]), rows, result, env, record_at)
         folder = inbox / anchor
         wheel = checked["wheel"]
         content = wheel_content(wheel)
CAP_KIT_ORACLE_PATCH_EOF
