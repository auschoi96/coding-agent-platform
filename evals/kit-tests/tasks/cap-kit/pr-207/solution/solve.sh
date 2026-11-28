#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/ops/bootstrap.py b/ops/bootstrap.py
index 069987b..40b4337 100644
--- a/ops/bootstrap.py
+++ b/ops/bootstrap.py
@@ -1134,7 +1134,10 @@ def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, to
 def deploy_job(catalog: str, anchor: str, env: str, ci_app: str, zip_name: str, wheel_name: str) -> dict:
     """The cap-deploy Job's settings (Jobs API 2.2), from the stored release: cap-deploy's wheel from releases/<anchor>/ on serverless
     environment 4 (Python 3.12, which the wheel needs), run as cap-ci in bootstrap mode with the environment's inputs from
-    releases/config/<env>/. One run at a time, the rest queued: two deploys at once could interleave their saved plans (gap 79)."""
+    releases/config/<env>/. One run at a time, the rest queued: two deploys at once could interleave their saved plans (gap 79).
+    cap-deploy's write modes run only as a run of this Job (PR-2a-7): the task passes its own run ID, and Job parameters pick the mode
+    (a run-now with job_parameters {"mode": "remove", "dry_run": "true", "discard_history": "true"} lists what a removal would delete),
+    so the argv a run gets is always this spec's."""
     releases = f"/Volumes/{catalog}/{SCHEMA}/{VOLUME}"
     return {
         "name": f"cap-deploy-{env}",
@@ -1142,6 +1145,8 @@ def deploy_job(catalog: str, anchor: str, env: str, ci_app: str, zip_name: str,
         "run_as": {"service_principal_name": ci_app},
         "max_concurrent_runs": 1,
         "queue": {"enabled": True},
+        "parameters": [{"name": "mode", "default": "bootstrap"}, {"name": "dry_run", "default": "false"},
+                       {"name": "discard_history", "default": "false"}],
         "timeout_seconds": DEPLOY_JOB_TIMEOUT,
         "environments": [{"environment_key": "deploy", "spec": {
             "environment_version": "4", "dependencies": [f"{releases}/{anchor}/{wheel_name}", SDK_PIN]}}],
@@ -1149,7 +1154,9 @@ def deploy_job(catalog: str, anchor: str, env: str, ci_app: str, zip_name: str,
                    "timeout_seconds": DEPLOY_JOB_TIMEOUT,
                    "python_wheel_task": {"package_name": "cap_kit_ops", "entry_point": "run", "parameters": [
                        "--release-zip", f"{releases}/{anchor}/{zip_name}", "--release", anchor, "--env", env,
-                       "--mode", "bootstrap", "--config", f"{releases}/config/{env}"]}}],
+                       "--mode", "{{job.parameters.mode}}", "--dry-run={{job.parameters.dry_run}}",
+                       "--discard-history={{job.parameters.discard_history}}", "--job-run", "{{job.run_id}}",
+                       "--config", f"{releases}/config/{env}"]}}],
     }
 
 
@@ -1288,6 +1295,14 @@ def start_and_watch(client, job_id: int, rows: list, result: dict, clock, sleep)
     waiting = ("QUEUED", "PENDING", "BLOCKED", "WAITING")  # a run going is watched before one queued behind it (WAITING_FOR_RETRY too)
     active = sorted((client.api_client.do("GET", "/api/2.2/jobs/runs/list", query={"job_id": job_id, "active_only": "true"}) or {})
                     .get("runs") or [], key=lambda r: (run_state(r)[0].startswith(waiting), r.get("start_time") or float("inf")))
+    for run in active:  # a removal going, or queued: install must not watch it as if it were the install (PR-2a-7)
+        got = run if run.get("job_parameters") is not None else (
+            client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": run["run_id"]}) or {})
+        given = {q.get("name"): q.get("value", q.get("default")) for q in got.get("job_parameters") or []}
+        if given.get("mode") == "remove":
+            what = "listing what a removal would delete (a dry run)" if given.get("dry_run") == "true" else "removing this install"
+            raise Stop(f"run {run['run_id']} of job {job_id} is {what} ({run_state(run)[0]}): wait for it to end, then run install "
+                       "again" + ("" if given.get("dry_run") == "true" else ", which installs afresh"))
     if active:
         run_id = active[0]["run_id"]
         step(rows, "deploy run", "INFO", f"run {run_id} is already {run_state(active[0])[0]}: watching it, not starting another")
diff --git a/ops/cap_kit_ops/deploy.py b/ops/cap_kit_ops/deploy.py
index dfdf52d..267fd15 100644
--- a/ops/cap_kit_ops/deploy.py
+++ b/ops/cap_kit_ops/deploy.py
@@ -62,6 +62,8 @@ HERE = Path(__file__).resolve().parent
 BUNDLES = ["core", "admin", "telemetry", "evals"]
 STAGES = ["core", "admin", "terraform", "telemetry", "evals"]  # the quickstart's order: telemetry reads Terraform's views
 MODES = ["plan", "bootstrap", "remove"]
+# The Job's task parameters a write mode's process must match (job_spec_values): its release, zip, environment and inputs.
+JOB_BOUND = ("--release-zip", "--release", "--env", "--config")
 # remove mode's order: each stage goes before what it reads (evals runs as cap-eval, whose rule set is Terraform's; telemetry reads
 # Terraform's views; Terraform reads the admin app and grants on core's objects).
 REMOVE_ORDER = ["evals", "telemetry", "terraform", "admin", "core"]
@@ -1000,13 +1002,97 @@ def parse(argv: list[str] | None) -> argparse.Namespace:
     p.add_argument("--mode", default="plan", help="plan, or bootstrap (the stages from core up to any one, in order): deploy what the "
                                                   "plan creates, then re-plan to 0")
     p.add_argument("--stages", default=",".join(STAGES), help="Stages to run, comma-separated; they always run in deploy order")
-    p.add_argument("--dry-run", action="store_true", help="remove mode: list what each stage would delete, and delete nothing")
-    p.add_argument("--discard-history", action="store_true",
+    # true or false, or bare for true: the Job passes {{job.parameters.dry_run}} and the like, and an unresolved reference fails here
+    p.add_argument("--dry-run", nargs="?", const="true", default="false", choices=["true", "false"],
+                   help="remove mode: list what each stage would delete, and delete nothing")
+    p.add_argument("--discard-history", nargs="?", const="true", default="false", choices=["true", "false"],
                    help="remove mode: core's destroy deletes its schemas with every table in them (the eval results, the traces' views): "
                         "say so")
+    p.add_argument("--job-run", help="This run's ID in cap-deploy-<env> ({{job.run_id}}): bootstrap and remove run only as a run of it")
     p.add_argument("--config", help="The environment's inputs (kit.yaml, coding-agent-config.json, kill-switch.json, client.json), put at "
                                     "config/<env>/: the folder the bootstrap wrote. Leave it out for an environment the release carries (dev)")
-    return p.parse_args(argv)
+    a = p.parse_args(argv)
+    a.dry_run, a.discard_history = a.dry_run == "true", a.discard_history == "true"
+    return a
+
+
+def job_spec_values(settings: dict) -> dict[str, str]:
+    """The literal --release-zip, --release, --env and --config in a cap-deploy Job's task parameters (the spec install wrote)."""
+    params = ((((settings.get("tasks") or [{}])[0]).get("python_wheel_task") or {}).get("parameters")) or []
+    return {flag: params[i + 1] for i, flag in enumerate(params[:-1]) if flag in JOB_BOUND}
+
+
+def active_runs(client, job_id: int) -> list[dict]:
+    return (client.api_client.do("GET", "/api/2.2/jobs/runs/list", query={"job_id": job_id, "active_only": "true"}) or {}).get("runs") or []
+
+
+def queued_after(client, job_id: int, me: str) -> None:
+    """remove mode's last step: a run of the Job queued while it removed will bootstrap afresh, on an empty workspace. Name it."""
+    try:
+        later = [r.get("run_id") for r in active_runs(client, job_id) if str(r.get("run_id")) != me]
+    except Exception as error:  # the removal is done: report, by class only, and don't fail it
+        say("queued_after", ok=False, reason=f"the Job's runs can't be read ({type(error).__name__}): check for a queued run yourself")
+        return
+    if later:
+        say("queued_after", runs=later, reason="queued while this removal ran: each will bootstrap afresh on the emptied workspace")
+
+
+def job_run_check(client, a) -> int:
+    """bootstrap and remove (a dry run too) run only as a RUNNING run of this environment's one cap-deploy-<env> Job (#190's, tagged
+    cap_kit: bootstrap), whose max_concurrent_runs of 1 keeps two from overlapping: a one-time submit is invisible to the Job's runs.
+    The run's parameters must be this process's, and its Job's spec must name this release, zip, environment and config, so a submit
+    that copies a running run's ID with another release or mode is refused. That guards against mistakes, not spoofing: one given the
+    same values would pass, and only admins can run as cap-ci (#198's re-check; PR-2a-7). Plan mode only reads, so it's free. Returns
+    the Job's ID."""
+    from databricks.sdk.errors import DatabricksError
+
+    name = f"cap-deploy-{a.env}"
+    if not a.job_run:
+        refuse(f"--mode {a.mode} runs only as a run of the Job {name}, which runs one at a time: start it from the bootstrap notebook "
+               "(install), not as a one-time submit")
+    if not re.fullmatch(r"[0-9]+", a.job_run):
+        refuse(f"--job-run {a.job_run!r} isn't a run ID: the Job's {{{{job.run_id}}}} didn't resolve")
+    try:
+        found, token = [], None
+        while True:
+            page = client.api_client.do("GET", "/api/2.2/jobs/list", query={"name": name, **({"page_token": token} if token else {})}) or {}
+            found += [j for j in page.get("jobs") or [] if ((j.get("settings") or {}).get("tags") or {}).get("cap_kit") == "bootstrap"]
+            token = page.get("next_page_token")
+            if not (page.get("has_more") and token):
+                break
+        if len(found) != 1:
+            refuse(f"{len(found)} Jobs named {name} are tagged cap_kit: bootstrap: there must be exactly the one the notebook's install made")
+        job_id = found[0]["job_id"]
+        job = client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": job_id}) or {}
+        run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": int(a.job_run)}) or {}
+        others = [r for r in active_runs(client, job_id) if str(r.get("run_id")) != a.job_run] if a.mode == "remove" else []
+    except DatabricksError as error:  # the class only; cap-ci reads the Job as a member of admins, which the bootstrap adds
+        refuse(f"the Job {name} or run {a.job_run} can't be read as cap-ci ({type(error).__name__}): cap-ci reads it as a member of "
+               "admins, which the bootstrap adds")
+    if run.get("job_id") != job_id:
+        refuse(f"run {a.job_run} isn't a run of {name} (job {job_id})")
+    concurrent = (job.get("settings") or {}).get("max_concurrent_runs")
+    if concurrent != 1:  # what keeps two write runs apart: a hand edit between installs must not quietly undo it
+        refuse(f"{name} allows {concurrent} runs at once, and a write mode is safe only one at a time: set max_concurrent_runs back to "
+               "1, or run the notebook's install, which resets the Job's spec")
+    state = (run.get("status") or {}).get("state") or (run.get("state") or {}).get("life_cycle_state")
+    if state != "RUNNING":
+        refuse(f"run {a.job_run} of {name} is {state}, not RUNNING: it isn't this run")
+    params = {q.get("name"): q.get("value", q.get("default")) for q in run.get("job_parameters") or []}
+    mine = {"mode": a.mode, "dry_run": str(a.dry_run).lower(), "discard_history": str(a.discard_history).lower()}
+    if params != mine:
+        refuse(f"run {a.job_run}'s parameters are {json.dumps(params, sort_keys=True)}, and this process's are {json.dumps(mine, sort_keys=True)}")
+    spec = job_spec_values(job.get("settings") or {})
+    argv = {k: v for k, v in {"--release-zip": a.release_zip, "--release": a.release, "--env": a.env, "--config": a.config}.items()
+            if v is not None}
+    if spec != argv:
+        refuse(f"{name}'s spec names {json.dumps(spec, sort_keys=True)}, and this process was given {json.dumps(argv, sort_keys=True)}")
+    if others:
+        refuse(f"--mode remove won't run with other runs of {name} going or queued: " + ", ".join(
+            f"run {r.get('run_id')} ({(r.get('status') or {}).get('state') or (r.get('state') or {}).get('life_cycle_state')})"
+            for r in others) + ". Wait for them to end, or cancel them, then run the removal again")
+    say("job_run", ok=True, job=job_id, run=int(a.job_run), state=state, **params)
+    return job_id
 
 
 def main(argv: list[str] | None = None, *, client=None, runner=run, downloader=download, tools: dict | None = None,
@@ -1039,7 +1125,9 @@ def main(argv: list[str] | None = None, *, client=None, runner=run, downloader=d
         client = WorkspaceClient()
     identity = client.current_user.me().user_name
     host = client.config.host
-    say("start", release=a.release, env=a.env, mode=a.mode, stages=[s for s in STAGES if s in stages], identity=identity)
+    say("start", release=a.release, env=a.env, mode=a.mode, stages=[s for s in STAGES if s in stages], identity=identity,
+        dry_run=a.dry_run, discard_history=a.discard_history, job_run=a.job_run)
+    job_id = job_run_check(client, a) if a.mode in ("bootstrap", "remove") else None
 
     work = Path(tempfile.mkdtemp(prefix="cap-deploy-", dir=work_root)).resolve()
     try:
@@ -1107,6 +1195,7 @@ def main(argv: list[str] | None = None, *, client=None, runner=run, downloader=d
             if not remove_record(client, values["vars"].get("core", {}).get("kit_folder")):
                 say("done", ok=False, failed="install_record")
                 return 1
+            queued_after(client, job_id, a.job_run)
             say("done", ok=True, commit=commit, target=target, removed=REMOVE_ORDER)
             return 0
         record_at = install_record(client, values["vars"].get("core", {}).get("kit_folder"), a.env, a.release, commit) \
CAP_KIT_ORACLE_PATCH_EOF
