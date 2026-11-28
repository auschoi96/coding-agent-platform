#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/cap_kit_ops/deploy.py b/ops/cap_kit_ops/deploy.py
index fbc3f0b..bbacb7e 100644
--- a/ops/cap_kit_ops/deploy.py
+++ b/ops/cap_kit_ops/deploy.py
@@ -478,10 +478,15 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         say(f"terraform_{step}", ok=rc == 0, **({} if rc == 0 else {"rc": rc, "tail": scrub(out + err, secrets)[-30:]}))
         return rc == 0
 
-    def state_addresses(step: str) -> set[str] | None:
+    def state_addresses(step: str, missing_is_empty: bool = False) -> set[str] | None:
+        """The state's addresses. A state with no snapshot yet (`state list` exits 1 with errStateNotFound, Terraform 1.17.1
+        internal/command/state_list.go) is empty only where the caller says so: the bootstrap's import, before a new environment's first
+        apply. A removal stops on it: nothing it could destroy would be named."""
         listed = tf(step, ["terraform", "state", "list", "-no-color"])
         if listed is None:
             return None
+        if listed[0] and missing_is_empty and "No state file was found!" in listed[1] + listed[2]:
+            return set()
         if listed[0]:
             say(f"terraform_{step}", ok=False, rc=listed[0], tail=scrub(listed[1] + listed[2], listed[3])[-30:])
             return None
@@ -544,7 +549,7 @@ def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bin
         config_id = str(published[0].get("name") or "").rsplit("/", 1)[-1]
         if not config_id:
             refuse("the published coding-agent config has no name to import it by")
-        present = state_addresses("state_list")
+        present = state_addresses("state_list", missing_is_empty=True)
         if present is None:
             return None
         if CONFIG_ADDRESS in present:
CAP_KIT_ORACLE_PATCH_EOF
