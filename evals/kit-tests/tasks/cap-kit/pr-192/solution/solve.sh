#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/cap_kit_ops/deploy.py b/ops/cap_kit_ops/deploy.py
index e9dd5fb..bfa2e0c 100644
--- a/ops/cap_kit_ops/deploy.py
+++ b/ops/cap_kit_ops/deploy.py
@@ -71,6 +71,11 @@ RECORD_STATUSES = {"started", "finished"}
 MODULE = "infra/terraform/workspace/modules/bundle-vars"
 TERRAFORM = "infra/terraform/workspace"
 TFSTATE_ENDPOINT = "projects/cap-tfstate/branches/production/endpoints/primary"  # bundles/core/resources/tfstate.yml
+# The workspace's one published coding-agent config (infra/terraform/workspace/coding_agent_config.tf). The API keeps one per workspace
+# and has no DELETE, so a published one is imported before the bootstrap's plan, as docs/quickstart.md's step 4 does, and replaced:
+# Austin, 2026-11-23, "Replace it" (a published config that differs from the kit's).
+CONFIG_ADDRESS = "restful_resource.coding_agent_config"
+CONFIG_API = "/api/ai-gateway/v2/coding-agent-configs"
 ENVIRONMENT = re.compile(r"[a-z][a-z0-9-]{0,39}")  # infra/terraform/workspace's own rule for var.environment
 # An environment's inputs, config/<env>/: what modules/bundle-vars and Terraform read (kit.tf, coding_agent_config.tf, main.tf,
 # clients.tf). The bootstrap's record of the kit's SPs sits beside them in its folder; it's allowed there unchecked, and never copied
@@ -368,7 +373,10 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
       (terraform v1.17.1 node_resource_apply_instance.go:293-338): nothing that existed before the run can be deleted. A retry plan with
       nothing to create applies nothing;
     - **then the plan must show no changes** (`plan -detailed-exitcode` exits 0), whatever happened before, a run with nothing to
-      create included."""
+      create included.
+    - **a coding-agent config already published** and not in state is imported first (docs/quickstart.md step 4's import), and its
+      `update` is the one change besides a create the plan may hold, whichever run imported it: the kit's config replaces it
+      (Austin's rule). Nothing else may be updated."""
     token = mint(client)
     rc, out, err = runner(["databricks", "postgres", "get-endpoint", TFSTATE_ENDPOINT, "-o", "json"], clean_env(bindir, home, host, token), kit)
     if rc:
@@ -436,6 +444,39 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         say(f"terraform_{step}", ok=rc == 0, **({} if rc == 0 else {"rc": rc, "tail": scrub(out + err, secrets)[-30:]}))
         return rc == 0
 
+    def import_config() -> bool | None:
+        """The published coding-agent config into this state, if there's one and the state doesn't hold it: True if imported, False if
+        nothing to do, None on an error (reported). Only its ID is printed: the config itself names the workspace's models and servers."""
+        token = mint(client)
+        rc, out, err = runner(["databricks", "api", "get", CONFIG_API, "-o", "json"], clean_env(bindir, home, host, token), kit)
+        if rc:
+            say("terraform_config", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:])
+            return None
+        published = parsed(out, f"api get {CONFIG_API}").get("coding_agent_configs") or []
+        if not published:
+            return False
+        if len(published) > 1:
+            refuse(f"{len(published)} coding-agent configs are published; the API keeps one per workspace, so this isn't one cap-deploy knows")
+        config_id = str(published[0].get("name") or "").rsplit("/", 1)[-1]
+        if not config_id:
+            refuse("the published coding-agent config has no name to import it by")
+        listed = tf("state_list", ["terraform", "state", "list", "-no-color"])
+        if listed is None:
+            return None
+        if listed[0]:
+            say("terraform_state_list", ok=False, rc=listed[0], tail=scrub(listed[1] + listed[2], listed[3])[-30:])
+            return None
+        if CONFIG_ADDRESS in listed[1].split():
+            return False
+        done = tf("import", ["terraform", "import", "-input=false", "-no-color", "-lock-timeout=120s", CONFIG_ADDRESS,
+                             json.dumps({"id": f"{CONFIG_API}/{config_id}", "path": CONFIG_API})])
+        if done is None:
+            return None
+        rc, out, err, secrets = done
+        say("terraform_import", ok=rc == 0, address=CONFIG_ADDRESS, id=config_id,
+            **({} if rc == 0 else {"rc": rc, "tail": scrub(out + err, secrets)[-30:]}))
+        return True if rc == 0 else None
+
     done = tf("init", ["terraform", "init", "-input=false", "-no-color", "-lockfile=readonly",
                        f"-backend-config=schema_name=cap_workspace_{environment}"])
     if done is None:
@@ -444,6 +485,11 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         say("terraform_init", ok=False, rc=done[0], tail=scrub(done[1] + done[2], done[3])[-30:])
         return False
     say("terraform_init", ok=True)
+    imported = False
+    if mode == "bootstrap":
+        imported = import_config()
+        if imported is None:
+            return False
     if plan("plan", plan_file) is None:
         return False
     changes = show("summary", plan_file)
@@ -451,12 +497,18 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         return False
     if mode == "plan":
         return True
-    others = sorted(f"{kind} {address}" for address, kind in changes.items() if kind not in (None, "create", "read"))
+    # The config is a singleton the kit replaces (Austin's rule), whichever run imported it: a run that imported it and failed before
+    # the apply leaves it in state, and the next must still finish.
+    replaced = changes.get(CONFIG_ADDRESS) == "update"
+    if replaced:
+        say("terraform_config", replaces="the published coding-agent config with the kit's", imported_now=bool(imported))
+    others = sorted(f"{kind} {address}" for address, kind in changes.items()
+                    if kind not in (None, "create", "read") and not (replaced and address == CONFIG_ADDRESS))
     if others:
         refuse(f"terraform: a bootstrap's plan only creates. Unexpected: {others[0]}" + (f" (and {len(others) - 1} more)" if len(others) > 1 else "")
                + f". All of them: {'; '.join(others)}. The state isn't a new environment's (cap_workspace_{environment})")
     creates = {address for address, kind in changes.items() if kind == "create"}
-    if not creates:
+    if not creates and not replaced:
         say("terraform_apply", ok=True, skipped="nothing to create")
     elif not apply("apply", plan_file):
         retry_file = work / "tfplan-retry"
@@ -466,10 +518,11 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         if again is None:
             return False
         extra = sorted(f"{kind} {address}" for address, kind in again.items()
-                       if kind not in (None, "read") and not (kind in ("create", "replace") and address in creates))
+                       if kind not in (None, "read") and not (kind in ("create", "replace") and address in creates)
+                       and not (replaced and address == CONFIG_ADDRESS and kind == "update"))
         if extra:
             refuse(f"terraform: the retry's plan does more than create what the first plan created: {'; '.join(extra)}")
-        retry = sorted(f"{kind} {address}" for address, kind in again.items() if kind in ("create", "replace"))
+        retry = sorted(f"{kind} {address}" for address, kind in again.items() if kind in ("create", "replace", "update"))
         say("terraform_retry", changes=retry)
         if retry and not apply("retry_apply", retry_file):
             return False
CAP_KIT_ORACLE_PATCH_EOF
