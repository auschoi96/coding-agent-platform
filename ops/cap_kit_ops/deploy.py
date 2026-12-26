"""cap-deploy: plan mode for the four bundles (M17 PR-2a-1) and Terraform (PR-2a-2), and bootstrap mode for every stage (core PR-2a-3a,
admin PR-2a-3a-2, terraform PR-2a-3b, telemetry and evals PR-2a-3b-2), one release per install (PR-2a-3c).

A run, as cap-ci on serverless:
1. Unpack the release zip into a new folder with no .git at or above it (DABs looks for .git by walking up, so a release inside a
   checkout would take that checkout's commit and branch), and verify it against --release, the release's published MANIFEST
   SHA-256. The check is this package's own copy of build_wheel.py, never the one inside the release.
2. Refuse a release whose COMMIT isn't the one this wheel was built for, or whose evals/harbor/build_wheel.py isn't byte for byte
   the copy that just checked it: one verifier, shared by the release and this wheel.
3. Put the environment's inputs in place: --config names the folder the bootstrap wrote (releases/config/<env>/), whose four files
   go to config/<env>/. Without it, the release must carry config/<env>/ itself (dev's).
4. Download the pinned CLI and Terraform (tools.json), each checked against its SHA-256.
5. Read the bundle values with terraform console from infra/terraform/workspace/modules/bundle-vars, passing the release's commit as
   kit_commit, and refuse any problem it names.
6. Refuse unless the run's identity is the environment's cap-ci and its workspace is kit.yaml's workspace_host.
7. In bootstrap mode, the one-shot rule (install_record): the kit folder's install record names the release that started the
   environment's install. With none, this run writes one naming its own release; a record of another release or environment is
   refused before any stage. A run of every stage that succeeded marks it finished.
8. Run the stages in deploy order, core, admin, terraform, telemetry, evals (--stages picks among them; the order never changes).
   A bundle stage is `bundle validate --strict`, then `bundle plan -o json`, read for its changes by resource key and action (never
   printed: a plan holds the resources' remote state). In bootstrap mode it goes on (see bundle_stage): the plan must hold no delete
   or recreate, that saved plan is deployed, and a re-plan must show nothing to do. Each command runs in a clean
   environment, holding the host, the Job credential's current token, the CLI's telemetry switched off and that bundle's
   BUNDLE_VAR_* values and nothing inherited, with -t <target>. A plan builds the evals bundle's wheel from the release
   (bundles/evals' artifact runs python3, the verified build_wheel.py, which inherits the CLI's environment), so the Job's own Python
   is on PATH. Proxy variables aren't passed (serverless needs none; spike S-A).
9. The terraform stage plans infra/terraform/workspace against the environment's state in Lakebase.
   - The state endpoint (bundles/core's project cap-tfstate) has its host read from the API, never written down.
   - A Lakebase credential is asked for before each terraform command and passed only as PGPASSWORD.
   - Init always names the environment's state schema, cap_workspace_<env>: versions.tf's default is dev's, so a missing override
     would read dev's state.
   - The restful provider takes the Job's token as the ephemeral ci_token, so no cap-ci secret exists here.
   - `show -json` is summarised over every action Terraform names, and an action it doesn't know stops the run.

With --change (plan mode only; PR-10b), the plan is of the environment's inputs after a change set: the folder is copied into this
run's private folder, checked by changes.py (load_change, apply_change over the applied inputs, check_kit_yaml, check_inputs) and its
diff printed as the `change` step, and the stages then plan with the changed config/<env>/. Until PR-10d the applied inputs are
--config's four files (version 0) and the applied release the finished install record's. YAML is read by Terraform's yamldecode.
Once every stage has planned, the run prints the plan envelope (PR-2b-2, envelope.py) as its `envelope` step: each stage's changes by
key and action, never a value, and their hash, which the approver signs. Apply mode (PR-2b-3) holds each stage's plan to it. Then its
`card` step (M7), for the command center: whether approve and apply would take that envelope and why not, each stage's counts,
deletes and replaces, and access changes (envelope.card), the approvers group's members apply would count, by userName, and the hours
an approval has.

In apply mode (PR-2b-3a; `--mode apply --change-id <id> --plan-run <run> --approvers-group <id>`, every stage, only as a run of the
Job) it applies an approved change set. On a finished install whose record pins the approvals table:
- the change is checked as in plan mode;
- the plan run is checked as this Job's, TERMINATED SUCCESS, mode plan for this change, on this release, and its envelope is read back
  (envelope.verify, complete, create-only on the approvals table, this release, base and tree);
- the approval of that envelope's hash is read as cap-ci (approvals.check);
- each stage is planned and applied as bootstrap does, but held to the envelope instead of to creates (envelope.outside, before the
  stage writes);
- then the inputs are written to cap_ops/inputs/<env>/<digest>/ (create only, manifest last), and the record moves last.
approvals-table mode is Terraform alone with `-target` on the approvals table and its two grants, for an install from before them,
then the pin; bootstrap pins the table after its Terraform stage.

In remove mode (`--mode remove --discard-history`, every stage) it runs the stages in reverse (REMOVE_ORDER): each bundle destroyed
(core's cap-tfstate unbound first), Terraform's KEPT_IN_PLACE addresses taken out of state and the rest destroyed by a plan that may
only delete, then the Lakebase project purged and the install record deleted. It never runs on target dev.

Nothing it prints holds a token. The exit code is 0 when every stage validated and planned, and in bootstrap mode, when each plan
held only creates that were deployed and re-planned to nothing (or held nothing to create), otherwise 1.
"""

import argparse
import base64
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from . import build_wheel  # this package's own copy of evals/harbor/build_wheel.py (ops/build_ops_wheel.py puts it here)
from . import changes  # PR-10's change-set format
from . import approvals  # PR-2b-1a's approval checks
from . import envelope  # PR-2b-2's plan envelope
from . import model_services_overlay  # Narrow Ext 1 overlay validation & upgrade migration
from . import skills_publish  # Ext 5: apply-time Unity Catalog skill validation and publish

HERE = Path(__file__).resolve().parent
BUNDLES = ["core", "admin", "telemetry", "evals"]
STAGES = ["core", "admin", "terraform", "telemetry", "evals"]  # the quickstart's order: telemetry reads Terraform's views
MODES = ["plan", "bootstrap", "remove", "apply", "approvals-table", "drift-check"]
# The modes that write, each only as a run of cap-deploy-<env> (job_run_check). apply and approvals-table are PR-2b-3a's. drift-check
# (the nightly drift check) writes only its cap_obs.ci_runs rows: it plans every stage of the installed release and inputs as plan mode
# does, so it runs only as a run of the Job, whose schedule starts it (shipped paused) and whose mode parameter defaults to it.
WRITE_MODES = ("bootstrap", "remove", "apply", "approvals-table", "drift-check")
# The write modes a command-center run must never reach (M7, spike c): they run only while the Job's direct ACL is its owner's alone, and
# never as a repair. The notebook takes cap-admin's CAN_MANAGE_RUN away before it starts one. apply is the command center's own mode.
OWNER_ONLY_MODES = ("bootstrap", "remove", "approvals-table")
# The Job's task parameters a write mode's process must match (job_spec_values): its release, zip, environment and inputs.
JOB_BOUND = ("--release-zip", "--release", "--env", "--config", "--approvers-group")
# remove mode's order: each stage goes before what it reads (evals runs as cap-eval, whose rule set is Terraform's; telemetry reads
# Terraform's views; Terraform reads the admin app and grants on core's objects).
REMOVE_ORDER = ["evals", "telemetry", "terraform", "admin", "core"]
# Terraform addresses remove mode takes out of state instead of destroying, and why. A test keeps the prevent_destroy ones equal to
# infra/terraform/workspace's. The two the bootstrap notebook also makes stay, so cap-ci keeps the rights core's destroy needs.
KEPT_IN_PLACE = {
    "restful_resource.coding_agent_config": "prevent_destroy, and the API has no DELETE: it stays published, and the next install imports it",
    "databricks_sql_table.harbor_trials": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.harbor_gate_results": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.harbor_gate_metric_results": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.harbor_task_quarantine": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.harbor_integrity": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.harbor_quality": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.judge_scores": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.faithfulness_answers": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.faithfulness_item_meta": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.study_specs_v1": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.study_calibration_v1": "prevent_destroy (append-only): core's schema delete takes it",
    "databricks_sql_table.ci_runs": "prevent_destroy: core's schema delete takes it",
    "databricks_sql_table.secret_expiry": "prevent_destroy: core's schema delete takes it",
    "databricks_sql_table.benchmark_examples": "prevent_destroy: core's schema delete takes it",
    "databricks_sql_table.value_sample_draws": "prevent_destroy: core's schema delete takes it",
    "databricks_sql_table.change_approvals": "prevent_destroy (append-only; its history is the approvals' proof): core's schema delete takes it",
    "databricks_sql_table.app_actions": "prevent_destroy (append-only; its history is the app actions' audit log): core's schema delete takes it",
    "databricks_sql_table.assistant_sessions": "prevent_destroy: core's schema delete takes it",
    "databricks_group_member.ci_admin": "the bootstrap notebook's too: cap-ci stays in admins",
    "databricks_grant.catalog_ci": "the bootstrap notebook's too: cap-ci keeps its catalog grants, which core's destroy needs",
    # The provider's delete of a rule set sends it with no rules at all (permissions/resource_access_control_rule_set.go @1.140.0)
    "databricks_access_control_rule_set.eval": "holds the bootstrap notebook's rule too (cap-ci manages cap-eval): a destroy would empty it",
    # Every instance (catalog_users["<principal>"]). The catalog is the adopter's, and a databricks_grant is authoritative for its principal:
    # its destroy revoked the admin's own USE_CATALOG on the scratch workspace (PR-2a-4's proof), a grant from before the kit.
    "databricks_grant.catalog_users": "USE_CATALOG on the adopter's own catalog: a destroy would revoke what the principal had there before the kit",
}


def kept(address: str) -> str | None:
    """The KEPT_IN_PLACE entry an address falls under (its resource, whatever its index), or None."""
    return next((k for k in KEPT_IN_PLACE if address == k or address.startswith(k + "[")), None)
# A bundle resource with prevent_destroy, unbound before its bundle's destroy (bundle/direct/bind.go:244-277 @v1.26.0 removes the state
# only) and deleted last: core's Lakebase project holds Terraform's state.
UNBIND_BEFORE_DESTROY = {"core": ["postgres_projects.cap_tfstate_project"]}  # bundles/core/resources/tfstate.yml
TFSTATE_PROJECT = "projects/cap-tfstate"
# What bootstrap mode deploys, in deploy order, as a prefix of STAGES: each stage reads what the ones before it made (admin core's
# cap-evals warehouse, Terraform the app, telemetry Terraform's T0 views, evals Terraform's grants and rule set and the clients volume).
BOOTSTRAP_STAGES = [STAGES[:n] for n in range(1, len(STAGES) + 1)]
# bundles/admin/resources/app.yml's app: its name, and where a deploy syncs its source_code_path (../app) under the bundle root
# (bundles/admin/databricks.yml's kit target: <kit_folder>/.bundle/cap-admin/<environment>). A test keeps them equal.
ADMIN_APP, ADMIN_APP_SOURCE = "cap-admin", "files/app"
# admin_code wedge detection and bounded post-failure poll (gap #102):
# - Databricks Apps can leave pending_deployment IN_PROGRESS ("Preparing source code") without advancing update_time; never auto-stop
#   cap-admin (drops active sessions) — fail fast with exact stop + recovery apply instructions.
# - databricks-sdk-go WaitGetDeploymentAppSucceeded (apps/api.go:771-773 @613a6e90) halts on a single GetDeployment error, so a transient
#   API error exits `bundle run cap_admin` non-zero while the server-side deployment still finishes.
ADMIN_CODE_WEDGE_SECONDS = 600
ADMIN_CODE_POLL_INTERVAL = 15
ADMIN_CODE_POLL_CAP = 900
ADMIN_CODE_MAX_POLL_ERRORS = 4
# The install record: one per kit folder, beside the bundles' roots (<kit_folder>/.bundle/...), which no bundle writes.
RECORD = ".cap-deploy/install.json"
RECORD_FIELDS = {"environment", "release", "commit", "status", "started_at", "finished_at"}
RECORD_STATUSES = {"started", "finished"}
# The bootstrap notebook's reopen mode re-points a started record to another checked release, and appends what it replaced to this
# list, which cap-deploy keeps and never writes itself (ops/bootstrap.py REOPENED and REOPEN_ENTRY; a test keeps them equal).
REOPENED, REOPEN_ENTRY = "reopened_from", {"release", "commit", "at", "by"}
# When bootstrap first started a Terraform apply for this install (null until then; absent in a record from before cap-deploy kept it).
# remove mode reads it to tell a Terraform state never written, which it skips, from one lost after an apply, which it stops on.
TF_APPLY = "terraform_apply_started_at"
# The applied inputs' digest (PR-10d): absent until apply mode's first apply (PR-2b), which writes the folder it names. Without it the
# environment's inputs are version 0, the --config folder the bootstrap wrote (the owner's decision).
INPUTS_DIGEST = "inputs_digest"
# PR-2b-3a: the approvals table's UC ID the install trusts (bootstrap or approvals-table pins it, the notebook's repin moves it), and
# the last change applied and when.
TABLE_PIN, APPLIED_CHANGE, APPLIED_AT = "approvals_table_id", "applied_change", "applied_at"
# PR-2b-3a-2: when the command center's code from the record's release was deployed (admin_code). An upgrade's record moves with it
# null, and success sets it, so null means that step is still owed: the next apply, or a re-run of this one, runs it.
ADMIN_CODE = "admin_code_at"
TABLE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
RECORD_OPTIONAL = {REOPENED, TF_APPLY, INPUTS_DIGEST, TABLE_PIN, APPLIED_CHANGE, APPLIED_AT, ADMIN_CODE}
# approvals-table mode's whole plan (`-target`): the table 2b-1b added and its two grants, created on an install from before it.
APPROVALS_TARGETS = ("databricks_sql_table.change_approvals", "databricks_grant.change_approvals", "databricks_grant.approvers_obs")
# The bootstrap's cap_ops volumes cap-deploy reads (ops/bootstrap.py KIT_VOLUMES; a test keeps them equal): the applied inputs, one
# immutable folder per digest, and the drafted change sets. VOLUMES is where the Job sees Unity Catalog volumes.
VOLUMES = Path("/Volumes")
OPS_SCHEMA, INPUTS_VOLUME, CHANGES_VOLUME = "cap_ops", "inputs", "changes"
MODULE = "infra/terraform/workspace/modules/bundle-vars"
TERRAFORM = "infra/terraform/workspace"
TFSTATE_ENDPOINT = "projects/cap-tfstate/branches/production/endpoints/primary"  # bundles/core/resources/tfstate.yml
# The workspace's one published coding-agent config (infra/terraform/workspace/coding_agent_config.tf). The API keeps one per workspace
# and has no DELETE, so a published one is imported before the bootstrap's plan, as docs/quickstart.md's step 4 does, and replaced:
# Austin, 2026-11-23, "Replace it" (a published config that differs from the kit's).
CONFIG_ADDRESS = "restful_resource.coding_agent_config"
CONFIG_API = "/api/ai-gateway/v2/coding-agent-configs"
ENVIRONMENT = re.compile(r"[a-z][a-z0-9-]{0,39}")  # infra/terraform/workspace's own rule for var.environment
# An environment's inputs, config/<env>/: what modules/bundle-vars and Terraform read (kit.tf, coding_agent_config.tf, main.tf,
# clients.tf). The bootstrap's record of the kit's SPs sits beside them in its folder; it's allowed there unchecked, and never copied
# or read.
INPUTS = ["kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json"]
NOT_INPUTS = {"identities.json"}
# show -json's resource_changes[].change.actions, as Terraform names them (internal/command/jsonplan/plan.go actionString @v1.17.1).
# None: nothing happens to the object. Anything not listed stops the run.
TF_ACTIONS = {
    ("no-op",): None, ("read",): "read", ("create",): "create", ("update",): "update", ("delete",): "delete",
    ("delete", "create"): "replace", ("create", "delete"): "replace", ("forget",): "forget",
    ("forget", "create"): "forget_and_create", ("create", "forget"): "forget_and_create",
}
DESTRUCTIVE = {"delete", "replace", "forget", "forget_and_create"}
# `bundle plan -o json`'s plan[<key>].action (bundle/deployplan/action.go:46-53 @v1.26.0). Anything else, "" (Undefined) included,
# stops the run. A state-only delete (gone, state_only) is a delete here: the text plan hides it, and a bootstrap refuses every one.
BUNDLE_ACTIONS = {"skip", "resize", "update", "update_id", "create", "recreate", "delete"}
BUNDLE_DESTRUCTIVE = {"recreate", "delete"}
T0 = time.monotonic()


def say(step: str, **fields) -> None:
    print(json.dumps({"step": step, "t": round(time.monotonic() - T0, 1), **fields}), flush=True)


def refuse(message: str):
    say("refused", reason=message)
    sys.exit(f"cap-deploy: {message}")


def run(cmd: list[str], env: dict[str, str], cwd: Path, stdin: str = "") -> tuple[int, str, str]:
    p = subprocess.run(cmd, env=env, cwd=cwd, input=stdin, capture_output=True, text=True, encoding="utf-8", timeout=1800)
    return p.returncode, p.stdout, p.stderr


def download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=300) as r:
        return r.read()


def scrub(text: str, secrets: list[str]) -> list[str]:
    """Output lines safe to print: a line holding a secret is dropped, not shown."""
    return [line if not any(s and s in line for s in secrets) else "<a line holding a secret, dropped>" for line in text.splitlines()]


def package_commit() -> str | None:
    """The release commit this wheel was built for (ops/build_ops_wheel.py writes it); none in a source checkout."""
    path = HERE / "COMMIT"
    return path.read_text(encoding="utf-8").strip() if path.is_file() else None


def no_git_above(path: Path) -> None:
    for folder in [path, *path.parents]:
        if (folder / ".git").exists():
            refuse(f"{folder} has a .git: DABs would read that repository's commit and branch, so a release unpacks only where no folder "
                   "at or above it is a checkout")


def fetch_tools(bindir: Path, tools: dict, downloader) -> dict[str, str]:
    """Each pinned tool's binary into bindir, from its official zip, checked against its SHA-256 first."""
    for name, pin in tools.items():
        data = downloader(pin["url"])
        if hashlib.sha256(data).hexdigest() != pin["sha256"]:
            refuse(f"{name} {pin['version']}: the download from {pin['url']} doesn't match the pinned SHA-256")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            (bindir / name).write_bytes(z.read(name))
        (bindir / name).chmod(0o700)
    return {name: pin["version"] for name, pin in tools.items()}


def host_of(url: str) -> str:
    url = url.strip().rstrip("/").lower()
    return url if url.startswith("https://") else f"https://{url}"


def clean_env(bindir: Path, home: Path, host: str, token: str | None = None, values: dict[str, str] | None = None) -> dict[str, str]:
    """A subprocess's whole environment. Nothing is inherited: a stray DATABRICKS_* or BUNDLE_VAR_* in the Job's own environment
    could point a command elsewhere or replace a value the bundle-vars module checked."""
    env = {"PATH": f"{bindir}:{Path(sys.executable).parent}:/usr/bin:/bin", "HOME": str(home), "DATABRICKS_HOST": host,
           "DATABRICKS_CONFIG_FILE": "/dev/null", "TF_IN_AUTOMATION": "1",
           # Vendor telemetry off (AGENTS.md): the CLI's upload to the workspace (libs/telemetry @v1.26.0) and Terraform's checkpoint.
           "DATABRICKS_CLI_DISABLE_TELEMETRY": "1", "CHECKPOINT_DISABLE": "1"}
    if token:
        # One credential, named: with more than one auth attribute present the SDK would pick by DATABRICKS_AUTH_TYPE.
        env.update(DATABRICKS_TOKEN=token, DATABRICKS_AUTH_TYPE="pat")
    env.update({f"BUNDLE_VAR_{k}": v for k, v in (values or {}).items()})
    return env


def mint(client) -> str:
    """The Job credential's current token, asked for again before each command (the SDK returns its cached token and refreshes it near
    expiry; spike S-A saw one token last a 65-minute run). It goes into that command's environment only, never argv."""
    return client.config.authenticate()["Authorization"].split(" ", 1)[1]


def environment_inputs(kit: Path, environment: str, folder: str | None) -> None:
    """config/<env>/ for this run. Without --config the release must carry it (dev's), so a run for another environment can't plan
    with nothing, or with dev's. With --config, the release must not carry it (a release's own folder isn't replaced), and the folder
    must hold the four inputs, each a regular file, and nothing else but the bootstrap's record.

    The inputs aren't bound to a hash here: they're the environment's own values, written by the admin (the bootstrap), in a volume
    cap-ci can also change through its catalog MANAGE. cap-ci deploys them anyway, and is a workspace admin, so a binding here would
    guard against nobody new. The binding that matters, the inputs an admin approved, is PR-2b's (the change set's digest in its
    approval)."""
    target = kit / "config" / environment
    if folder is None:
        if not target.is_dir():
            refuse(f"the release carries no config/{environment}/: pass --config, the folder the bootstrap wrote "
                   f"(/Volumes/<catalog>/cap_ops/releases/config/{environment})")
        return
    if target.exists():
        refuse(f"the release carries config/{environment}/ already, which --config would replace: leave --config out for this environment")
    source = Path(folder)
    try:
        if not source.is_dir():
            refuse(f"--config {folder} isn't a folder")
        present = {p.name for p in source.iterdir()}
    except OSError as error:  # the folder is read through /Volumes in the Job
        refuse(f"--config {folder} can't be listed ({type(error).__name__}: {error.strerror or error})")
    missing = [name for name in INPUTS if name not in present]
    if missing:
        refuse(f"--config {folder} lacks {', '.join(missing)}: an environment's inputs are {', '.join(INPUTS)}")
    extra = sorted(present - set(INPUTS) - NOT_INPUTS)
    if extra:
        refuse(f"--config {folder} also holds {', '.join(extra)}, which nothing reads: an environment's inputs are {', '.join(INPUTS)}")
    target.mkdir(parents=True)
    for name in INPUTS:
        if (source / name).is_symlink() or not (source / name).is_file():
            refuse(f"--config {folder}: {name} isn't a regular file")
        try:
            shutil.copyfile(source / name, target / name)
        except OSError as error:
            refuse(f"--config {folder}: {name} can't be read ({type(error).__name__}: {error.strerror or error})")
    say("config", source=folder, files=INPUTS)


# A change set's folder, copied before anything reads it: at most this many entries, and changes.py's own byte limits.
CHANGE_ENTRIES = 10_000
UNPARSABLE = "!unparsable"  # yamldecode's failure, as parse_yaml's console expression marks it (a JSON text never starts with "!")


def copy_change(source: str, dest: Path) -> None:
    """--change's folder, copied into this run's private folder before anything reads it (copy, then verify: what's checked is what's
    planned, whatever changes on the volume afterwards). A link is copied as a link, so load_change refuses it by name; anything but a
    folder, a file or a link stops the copy, and so does a folder of more than CHANGE_ENTRIES entries or more bytes than a change set
    may hold. A file is opened without following a link and read only up to the bytes left, so one swapped or grown during the copy
    can't take it past the bound."""
    import os
    import stat

    src, total, entries = Path(source), 0, 0
    limit = changes.CHANGE_JSON_MAX + changes.CHANGE_MAX
    try:
        if src.is_symlink() or not src.is_dir():
            refuse(f"--change {source} isn't a folder")
        dest.mkdir()
        for root, dirs, files in os.walk(src):  # os.walk lists a link to a folder in dirs and never descends into it
            here = Path(root)
            for name in sorted(dirs + files):
                entries += 1
                if entries > CHANGE_ENTRIES:
                    refuse(f"--change {source} holds more than {CHANGE_ENTRIES} entries")
                item, copy = here / name, dest / here.relative_to(src) / name
                if item.is_symlink():
                    os.symlink(os.readlink(item), copy)
                elif item.is_dir():
                    copy.mkdir()
                elif item.is_file():
                    fd = os.open(item, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)  # a fifo swapped in can't block the open
                    try:
                        if not stat.S_ISREG(os.fstat(fd).st_mode):
                            refuse(f"--change {source}: {here.relative_to(src) / name} isn't a regular file")
                        with os.fdopen(fd, "rb") as handle:
                            fd, data = None, handle.read(limit - total + 1)
                    finally:
                        if fd is not None:
                            os.close(fd)
                    total += len(data)
                    if total > limit:
                        refuse(f"--change {source} holds more than {limit} bytes")
                    copy.write_bytes(data)
                else:
                    refuse(f"--change {source}: {here.relative_to(src) / name} isn't a file, a folder or a link")
    except OSError as error:
        refuse(f"--change {source} can't be copied ({type(error).__name__}: {error.strerror or error})")


def parse_yaml(files: dict[str, bytes], work: Path, env: dict[str, str], runner) -> dict:
    """Each file's document as Terraform's yamldecode reads it (the parser Terraform reads kit.yaml with: the owner's choice, PR-10b),
    in one terraform console call in an empty folder; UNPARSABLE for a file it refuses. Call it only on files check_plain_yaml passed:
    yamldecode expands aliases without limit, so an alias bomb would exhaust the run (the verifier, #247). Each document comes back
    base64-encoded, since the console prints strings Go-quoted (\\x7f, \\U000e0001), which isn't JSON."""
    if not files:
        return {}
    folder = work / "yaml"
    folder.mkdir()
    keys = sorted(files)
    for i, key in enumerate(keys):
        (folder / f"{i}.yaml").write_bytes(files[key])
    expression = "jsonencode({" + ", ".join(
        f'"{i}" = try(base64encode(jsonencode(yamldecode(file({json.dumps(str(folder / f"{i}.yaml"))})))), "{UNPARSABLE}")'
        for i in range(len(keys))) + "})"
    rc, out, err = runner(["terraform", f"-chdir={folder}", "console", "-no-color"], env, folder, expression)
    if rc:
        refuse(f"terraform console couldn't read the change's YAML: {' '.join(scrub(err, [])[-5:])}")
    raw = json.loads(json.loads(out))
    return {key: UNPARSABLE if raw[str(i)] == UNPARSABLE else json.loads(base64.b64decode(raw[str(i)]).decode("utf-8"))
            for i, key in enumerate(keys)}


def applied_inputs(record: dict, env: str, catalog: str, config: Path) -> dict:
    """The environment's applied inputs tree (PR-10d). With the record's inputs_digest: the immutable folder
    <VOLUMES>/<catalog>/cap_ops/inputs/<env>/<digest>/ apply mode wrote, read as --verify-release reads a release (the owner's rule):
    its INPUTS a regular file whose SHA-256 is the digest the folder is named by, every line checked, every listed file a regular one
    at an input path inside the folder matching its SHA-256, no link anywhere and nothing unlisted, and the four config inputs among
    them. Without one: version 0, --config's four files (put at config/<env>/ already)."""
    digest = record.get(INPUTS_DIGEST)
    if digest is None:
        return {f"config/{env}/{name}": ("100644", (config / name).read_bytes()) for name in INPUTS}
    return inputs_folder(VOLUMES / catalog / OPS_SCHEMA / INPUTS_VOLUME / env / digest, digest, env)


def _input_files(folder: Path, tree: dict) -> set[str]:
    """Inventory an input snapshot, including an interrupted one. Never follow a link or accept extra files."""
    import os
    import stat

    where, listing = f"the applied inputs {folder}", build_wheel.INPUTS_FILE
    if folder.is_symlink() or not folder.is_dir():
        refuse(f"{where} isn't a regular folder")

    def unreadable(error: OSError):  # verify_release's rule: a folder the walk can't list would be skipped, unchecked
        if isinstance(error, FileNotFoundError):
            raise error
        refuse(f"{where}: {error.filename} can't be listed ({error.strerror or error}): every folder of the applied inputs must be "
               "readable")

    parents = {"/".join(p.split("/")[:i]) for p in [*tree, listing] for i in range(1, p.count("/") + 1)}
    present = set()
    for top, dirs, files in os.walk(folder, onerror=unreadable):  # a link to a folder is listed in dirs and never followed
        for name in dirs + files:
            item, rel = Path(top) / name, (Path(top) / name).relative_to(folder).as_posix()
            mode = item.lstat().st_mode
            if stat.S_ISLNK(mode):
                refuse(f"{where}: {rel} is a link")
            if name in dirs and (rel not in parents or not stat.S_ISDIR(mode)):
                refuse(f"{where} holds a folder its {listing} lists nothing in: {rel!r}")
            if name in files:
                if not stat.S_ISREG(mode):
                    refuse(f"{where}: {rel} isn't a regular file")
                present.add(rel)
    if extra := sorted(present - set(tree) - {listing}):
        refuse(f"{where} holds what its {listing} doesn't list: {', '.join(map(repr, extra[:5]))}")
    return present


def inputs_folder(folder: Path, digest: str, env: str) -> dict:
    """An inputs folder read as --verify-release reads a release (applied_inputs' rules; apply mode's write reads its own back the
    same way): its tree, or a refusal naming what's wrong."""

    where, listing = f"the applied inputs {folder}", build_wheel.INPUTS_FILE
    try:
        if folder.is_symlink() or not folder.is_dir():
            refuse(f"{where} isn't a folder: the record's {INPUTS_DIGEST} names inputs no apply wrote")
        if (folder / listing).is_symlink() or not (folder / listing).is_file():
            refuse(f"{where}/{listing} isn't a regular file")
        if hashlib.sha256((folder / listing).read_bytes()).hexdigest() != digest:
            refuse(f"{where}: its {listing} isn't the record's {INPUTS_DIGEST} {digest[:12]}: not what was applied, or changed since")
        root, tree = folder.resolve(), {}
        for path, executable, sha in build_wheel.read_manifest(folder, listing):
            if changes.root_of(path, env) is None:
                refuse(f"{where}: {listing} lists {path}, which isn't an input path for {env}")
            if executable and changes.root_of(path, env) != "tasks":
                refuse(f"{where}: {listing} lists {path} executable, which only a task's own scripts are")
            tree[path] = ("100755" if executable else "100644", build_wheel.checked_file(folder, root, path, sha, listing))
        if changes.digest(tree) != digest:  # the tree as read gives the record's digest, end to end (the verifier, #252)
            refuse(f"{where}: what it holds doesn't give the record's {INPUTS_DIGEST} {digest[:12]}")

        _input_files(folder, tree)
        if missing := [name for name in INPUTS if f"config/{env}/{name}" not in tree]:
            refuse(f"{where} lacks config/{env}/{', '.join(missing)}: an environment's inputs hold all four")
    except OSError as error:
        refuse(f"{where} can't be read ({type(error).__name__}: {error.strerror or error})")
    return tree


def planned_change(a, kit: Path, record: dict | None, record_at: str | None, catalog: str, work: Path, env: dict[str, str],
                   runner, installed: dict | None = None, staged: list[Path] = ()) -> tuple[changes.Change, dict]:
    """--change in plan mode: the change set checked against the environment's applied inputs and printed as the `change` step (the
    approver's diff), then its config/<env>/ put in place of --config's, which the stages plan with. Refused with every problem named.
    The other inputs (envs/, tasks, skills) and INPUTS, their manifest, are written into the release folder too (PR-10c), so the evals
    stage's wheel ships them (build_wheel.py input_files); `in_wheel` lists every input it ships. `installed` is the applied inputs tree
    main read for the record's inputs_digest (PR-2b-3a-2), so the change is checked against the very tree the values were read from.
    `staged` are the applied inputs main put in the release folder for its first read of the values: they go out before the change's
    whole tree comes in, so a change that edits or deletes one leaves no stale copy."""
    if record_at is None:
        refuse(f"--change plans a change to a finished install, and config/{a.env}/kit.yaml names no kit_folder, where its record is")
    if record is None or record["status"] != "finished" or record["environment"] != a.env:
        found = "none" if record is None else f"{record['environment']}'s, {record['status']}"
        refuse(f"--change plans a change to a finished install, and {record_at}'s record is {found}: run the install first")
    if not catalog:
        refuse(f"--change: config/{a.env}/kit.yaml names no catalog, whose cap_ops volumes hold the drafts and the applied inputs")
    drafts, given = VOLUMES / catalog / OPS_SCHEMA / CHANGES_VOLUME, Path(a.change)
    if given.parent != drafts or not changes.CHANGE_ID.fullmatch(given.name):
        refuse(f"--change {a.change} isn't a drafted change set: it's {drafts}/<id>, the folder named by its change.json id (PR-10d)")
    config = kit / "config" / a.env
    kit_path = f"config/{a.env}/kit.yaml"
    applied = installed if installed is not None else applied_inputs(record, a.env, catalog, config)
    copy_change(a.change, work / "change")
    release_paths = {path for path, _, _ in build_wheel.read_manifest(kit)}
    try:
        change = changes.load_change(work / "change", a.env)
        if change.id != given.name:
            refuse(f"--change {a.change}: its change.json id is {change.id!r}, and a change set's folder is named by its id")
        new = changes.apply_change(applied, record["release"], change, a.release, release_paths, env=a.env)
    except changes.ChangeError as error:
        refuse(f"--change {a.change}: {error}")
    yaml_paths = sorted(
        path for path in new
        if (path.endswith(".yaml") or path.endswith(".yml"))
        and changes.root_of(path, a.env) in ("config", "envs", "bundles")
    )
    old_yaml_paths = sorted(
        path for path in applied
        if path != kit_path
        and (path.endswith(".yaml") or path.endswith(".yml"))
        and changes.root_of(path, a.env) in ("config", "envs", "bundles")
        and applied[path] != new.get(path)
    )
    files = {
        "the applied kit.yaml": applied[kit_path][1],
        **{f"the applied {path}": applied[path][1] for path in old_yaml_paths},
        **{path: new[path][1] for path in yaml_paths},
    }
    # Every file plain before Terraform reads any (an alias bomb would exhaust it); comment-only files are empty documents, which
    # yamldecode refuses and PyYAML reads as null.
    if plain := [f"{path}: {p}" for path, data in files.items() for p in changes.check_plain_yaml(data.decode("utf-8", "replace"))]:
        refuse(f"--change {a.change}: " + "; ".join(plain))
    empty = {path for path, data in files.items()
             if all(not x.strip(" \t") or x.lstrip(" \t").startswith("#") for x in data.decode("utf-8", "replace").split("\n"))}
    docs = {**dict.fromkeys(empty), **parse_yaml({p: d for p, d in files.items() if p not in empty}, work, env, runner)}
    problems = [f"{path} isn't YAML Terraform reads" for path in yaml_paths if docs[path] == UNPARSABLE]
    texts = {
        **{
            applied[path][1].decode("utf-8"): docs[f"the applied {path}"]
            for path in old_yaml_paths
            if docs[f"the applied {path}"] != UNPARSABLE
        },
        **{new[path][1].decode("utf-8"): docs[path] for path in yaml_paths if docs[path] != UNPARSABLE},
    }

    def load_yaml(text: str):
        if text not in texts:
            raise ValueError("unreadable")
        return texts[text]
    old, cur = docs["the applied kit.yaml"], docs[kit_path]
    if not isinstance(old, dict) or not isinstance(cur, dict):
        problems.append(f"{kit_path} isn't a mapping, before or after the change")
        old, cur = old if isinstance(old, dict) else {}, cur if isinstance(cur, dict) else {}
    evals = (cur.get("bundles") or {}).get("evals") if isinstance(cur.get("bundles"), dict) else None
    problems += changes.check_kit_yaml(old, cur)
    problems += changes.check_inputs(new, a.env, release_paths, load_yaml, (evals or {}).get("eval_suite") if isinstance(evals, dict) else None)
    problems += skills_publish.check_tree_skills(new, kit, a.env, catalog)
    diff = [] if problems else changes.report(
        applied, new, a.env, kit_yaml=(old, cur), load_yaml=load_yaml,
        releases=(change.base[0], change.tree[0]), release_root=kit,
    )
    say("change", id=change.id, base=list(change.base), tree=list(change.tree), files=len(change.files),
        diff=diff, in_wheel=sorted(path for path in new if build_wheel.wanted(path, build_wheel.ROOTS)), problems=problems)
    if problems:
        refuse(f"--change {a.change}: " + "; ".join(problems))
    for path in staged:
        path.unlink()
    overlay_p = model_services_overlay.overlay_rel_path(a.env)
    overlay_doc = docs.get(overlay_p) if overlay_p in docs and docs.get(overlay_p) != UNPARSABLE else None
    put_inputs(kit, a.env, new, f"--change {a.change}", overlay_doc=overlay_doc)
    return change, new


def _upgraded_overlay_bytes(
    env: str,
    path: str,
    data: bytes,
    *,
    overlay_doc=None,
    work: Path | None = None,
    tf_env: dict[str, str] | None = None,
    runner=None,
) -> tuple[bytes, list[str]]:
    """Ensure legacy 2-entry `model_services_<env>.yml` overlays carry the `cap-trial` SP rate-limit entry when staged."""
    if path != model_services_overlay.overlay_rel_path(env):
        return data, []
    doc = overlay_doc
    if doc is None and work is not None and tf_env is not None and runner is not None:
        text = data.decode("utf-8", "replace")
        if not changes.check_plain_yaml(text) and any(
            x.strip(" \t") and not x.lstrip(" \t").startswith("#") for x in text.split("\n")
        ):
            parsed_docs = parse_yaml({path: data}, work, tf_env, runner)
            candidate = parsed_docs.get(path)
            if candidate != UNPARSABLE:
                doc = candidate
    if doc is None:
        return data, []
    rendered, upgraded = model_services_overlay.ensure_trial_rate_limit(doc, env)
    if rendered is None:
        return data, []
    return rendered.encode("utf-8"), upgraded


def put_inputs(
    kit: Path,
    env: str,
    tree: dict,
    what: str,
    rest: bool = True,
    *,
    overlay_doc=None,
    work: Path | None = None,
    tf_env: dict[str, str] | None = None,
    runner=None,
) -> list[Path]:
    """An inputs tree put in the release folder in place of --config's: config/<env>/'s four inputs and, with `rest`, every other input
    it holds (envs/, tasks, skills) plus INPUTS, their manifest, which the evals stage's wheel ships (PR-10c; build_wheel.py
    input_files). Nothing it writes may shadow the release. Without `rest`, only what the first read of the values needs besides the
    four: the bundles' own input (the model-services overlay, which bundle-vars reads with the release's). Those files are returned,
    for the change's whole tree to replace once it is checked."""
    if rest and ((kit / build_wheel.INPUTS_FILE).exists() or (kit / build_wheel.INPUTS_FILE).is_symlink()):
        refuse(f"the release carries a {build_wheel.INPUTS_FILE} of its own, which cap-deploy writes")
    for name in INPUTS:
        (kit / "config" / env / name).write_bytes(tree[f"config/{env}/{name}"][1])
    staged = []
    staged_tree = dict(tree)
    for path, (mode, data) in sorted(tree.items()):
        target = kit / path
        root = changes.root_of(path, env)
        if root == "config" or (not rest and root != "bundles"):
            continue
        if target.exists() or target.is_symlink():  # apply_change refused shadowing the release; this is the write's own guard
            refuse(f"{what}: {path} is in the release already")
        out_data = data
        if rest:
            out_data, upgraded = _upgraded_overlay_bytes(
                env, path, data, overlay_doc=overlay_doc, work=work, tf_env=tf_env, runner=runner,
            )
            if upgraded:
                say("overlay_trial_rate_limit", path=path, services=upgraded)
                staged_tree[path] = (mode, out_data)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(out_data)
        target.chmod(0o755 if mode == "100755" else 0o644)
        staged.append(target)
    if rest:
        (kit / build_wheel.INPUTS_FILE).write_bytes(changes.manifest(staged_tree))
    return staged


def module_values(kit: Path, environment: str, commit: str, env: dict[str, str], runner) -> dict:
    # kit.yaml's top-level warehouse_id (the approvals are read on it) and workspace_id (the approvers group's name) too (PR-2b-3a).
    # Keep the study policy out of BUNDLE_VAR_* overrides. Use the same decoded inputs and target-specific model inventory
    # as bundle-vars, including the installed overlay or the change's replacement. Only the final values drive the render.
    # Don't request any extra configuration for deployments without the opt-in.
    # Ask Terraform to resolve ambiguous or escaped keys as well as explicit ones.
    policy_path = kit / "config" / environment / "kit.yaml"
    document = policy_path.read_bytes() if policy_path.is_file() else b""
    study = ""
    if b"study_reader_model_services" in document or b"\\" in document:
        study = (", study = try(local.kit.terraform.study_reader_model_services, []) == [] ? null : "
                 "{config = local.kit, killed = local.kill_switch_list, created = local.created}")
    expression = ("jsonencode({problems = local.problems, vars = local.vars, target = local.target, host = local.workspace_host, "
                  "warehouse = try(tostring(local.kit.warehouse_id), \"\"), workspace_id = try(tostring(local.kit.workspace_id), \"\")"
                  + study + "})")
    rc, out, err = runner(["terraform", f"-chdir={kit / MODULE}", "console", "-no-color", f"-var=environment={environment}",
                           f"-var=repo={kit}", f"-var=kit_commit={commit}"], env, kit, expression)
    if rc:
        refuse(f"terraform console on {MODULE} failed: {' '.join(scrub(err, [])[-5:])}")
    return json.loads(json.loads(out))


def study_group_id(client, name: str) -> str:
    """Require the same empty, isolated account group in both SCIM views. Assignment is an operator action."""
    workspace = "/api/2.0/preview/scim/v2/Groups"
    account = "/api/2.0/account/scim/v2/Groups"
    try:
        page = client.api_client.do("GET", workspace, query={"filter": f'displayName eq "{name}"', "attributes": "id,displayName"})
        if (page.get("totalResults", 1) != 1 or page.get("startIndex", 1) != 1 or page.get("next_page_token")
                or page.get("has_more") or not isinstance(page.get("Resources"), list) or len(page["Resources"]) != 1):
            refuse(f"{name} must be one account group assigned to this workspace before enabling study access")
        entry, = page["Resources"]
        gid = entry["id"]
        if entry["displayName"] != name or not re.fullmatch(r"[1-9][0-9]{0,18}", gid):
            refuse(f"the workspace group does not exactly match {name}")
        # Studio connects the group separately. Visibility alone cannot distinguish USER from ADMIN.
        assignments = client.api_client.do("GET", "/api/2.0/preview/permissionassignments")
        if (assignments.get("next_page_token") or assignments.get("has_more")
                or not isinstance(assignments.get("permission_assignments"), list)):
            refuse(f"cannot verify {name} from incomplete workspace assignments")
        matches = []
        for row in assignments["permission_assignments"]:
            principal = row["principal"]
            if str(principal["principal_id"]) == gid or name in (principal.get("group_name"), principal.get("display_name")):
                matches.append(row)
        if (len(matches) != 1 or str(matches[0]["principal"]["principal_id"]) != gid or matches[0].get("error")
                or matches[0].get("permissions") != ["USER"]):
            refuse(f"{name} needs exactly one USER assignment to this workspace before enabling study access")
        # A list response can omit members. Only the workspace view may carry the two automatic access entitlements.
        for root in (workspace, account):
            group = client.api_client.do("GET", f"{root}/{gid}")
            allowed = {"workspace-access", "databricks-sql-access"} if root == workspace else set()
            entitlements = group.get("entitlements", [])
            if (group["id"] != gid or group["displayName"] != name
                    or group.get("meta", {}).get("resourceType") not in (None, "Group")
                    or any(group.get(field, []) != [] for field in ("members", "roles", "groups"))
                    or not isinstance(entitlements, list)
                    or any(not isinstance(e, dict) or e.get("value") not in allowed for e in entitlements)):
                refuse(f"{name} must be the same empty account and workspace group without roles, parent groups, "
                       "account entitlements or extra workspace entitlements")
        return gid
    except Exception as error:
        refuse(f"could not verify the assigned study group {name} as cap-ci ({type(error).__name__})")


def study_warehouse_permissions(kit: Path, environment: str, values: dict, client) -> dict[str, str]:
    """Resolve the approved group names and IDs without changing the verified release."""
    policy = values.get("study")
    if policy is None:
        return {}
    config = policy["config"]
    if problems := changes._study_reader_access_problems(config):
        refuse("; ".join(problems))
    services = set(config["terraform"]["study_reader_model_services"]) - set(policy["killed"])
    if not services:
        return {}  # A kill or opt-out must not depend on the removed group's visibility or membership.
    if not services.issubset(policy["created"]):
        refuse("terraform.study_reader_model_services must name model services deployed by this core target")
    workspace_id = values["workspace_id"]
    try:
        actual = str(client.get_workspace_id())
    except Exception as error:
        refuse(f"could not verify the study group workspace as cap-ci ({type(error).__name__})")
    if not re.fullmatch(r"[1-9][0-9]{0,18}", workspace_id) or actual != workspace_id:
        refuse("the study group workspace_id does not match the deployment workspace")
    names = [f"cap-study-model-{workspace_id}-{environment}-{service}" for service in sorted(services)]
    groups = {name: study_group_id(client, name) for name in names}
    if len(set(groups.values())) != len(groups):
        refuse("each dedicated study group must have a distinct SCIM ID")
    say("study_warehouse_permissions", warehouse="cap-evals", level="CAN_USE", groups=groups)
    return groups


def _stopped_warehouse_grant(client, catalog, environment, workspace, warehouse, application, runner):
    """Only a closed, failed run's last outstanding direct grant can be reconciled by the bundle."""
    root = VOLUMES / catalog / OPS_SCHEMA / INPUTS_VOLUME / "_studio_readers" / environment
    matches = []
    for path in (root / "pending").glob("*.json"):
        if not re.fullmatch(r"[1-9][0-9]{0,18}", path.stem) or not path.is_file() or path.is_symlink():
            refuse("cannot verify the pending reader cleanup")
        lease = json.loads(path.read_bytes())
        if not any(item.get("app") == application for item in lease["items"]):
            continue
        req = lease["request"]
        if (lease.get("closing") is not True or lease.get("released") or lease.get("workspace") != workspace
                or lease.get("warehouse") != warehouse or req.get("catalog") != catalog or req.get("env") != environment
                or req.get("run") != path.stem or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", req["study"])
                or any(item.get("pending") or item.get("marker") or item.get("credential") or item.get("temporary")
                       for item in lease["items"])):
            refuse("reader cleanup is not bound to a closed measurement")
        packet = (root / "profiles" / (req["study"] + ".json")).read_bytes()
        profile = json.loads(packet)
        readers = [r.get("application_id") for r in profile["readers"]]
        if (hashlib.sha256(packet).hexdigest() != req["pair"] or profile["workspace_id"] != workspace
                or profile["study_id"] != req["study"] or profile["warehouse_id"] != warehouse
                or len(readers) != 2 or len(set(readers)) != 2 or readers != [i["app"] for i in lease["items"]]):
            refuse("the reader registration no longer matches the cleanup receipt")
        for item in lease["items"]:
            own = item["app"] == application
            if item.get("added") != (["warehouse"] if own else []) or (
                    own and ("warehouse" not in item["needed"] or item["removals"].get("warehouse") != "sent")):
                refuse("cannot confirm Studio added only this remaining warehouse permission")
        run = client.jobs.get_run(run_id=int(req["run"]))
        if (run.run_id != int(req["run"]) or not run.job_id or not run.end_time
                or client.jobs.get(job_id=run.job_id).run_as_user_name != runner):
            refuse("the reader cleanup needs a terminated evaluation Job")
        matches.append({"run": req["run"], "pair": req["pair"], "revision": req["revision"]})
    if len(matches) != 1:
        refuse("unrelated warehouse permission detected, review the direct grants before deploying")
    return matches[0]


def study_warehouse_scope(client, environment, installed, values, groups):
    """Bind the exact direct ACL, not just the warehouse permissions resource key."""
    try:
        warehouse, = (w for w in client.warehouses.list() if w.name == "cap-evals")
        wid = warehouse.id
        if not re.fullmatch(r"[a-f0-9]{16}", wid):
            refuse("cannot verify the study warehouse")
        core = installed["vars"]["core"]
        def retained(v):
            return {("sp", v["ci_application_id"], "IS_OWNER"), ("sp", v["eval_application_id"], "CAN_USE"),
                    ("sp", v["trial_application_id"], "CAN_USE"),
                    ("group", v.get("command_center_group") or "admins", "CAN_USE")}

        desired = retained(values["vars"]["core"]) | {("group", name, "CAN_USE") for name in groups}
        existing = retained(core)
        entries = client.warehouses.get_permissions(warehouse_id=wid).access_control_list
        observed = set()
        for row in entries:
            for permission in row.all_permissions:
                if permission.inherited or permission.inherited_from_object:
                    continue
                identities = [(kind, name) for kind, name in (("sp", row.service_principal_name),
                              ("group", row.group_name), ("user", row.user_name)) if name]
                (kind, name), = identities
                grant = (kind, name, permission.permission_level.value)
                if grant in observed:
                    refuse("ambiguous direct warehouse permission")
                observed.add(grant)
        if not existing <= observed:
            refuse("required warehouse ownership or access changed outside the kit")
        actual = observed - existing
        previous = installed.get("study") or {}
        config = previous.get("config", {}).get("terraform", {})
        known = set(config.get("study_reader_model_services", [])) - set(previous.get("killed", []))
        allowed = set(groups) | {f"cap-study-model-{installed['workspace_id']}-{environment}-{s}" for s in known}
        extra = actual - {("group", name, "CAN_USE") for name in allowed}
        receipt = None
        if extra:
            (kind, app, permission), = extra
            if kind != "sp" or permission != "CAN_USE" or not re.fullmatch(r"[0-9a-f-]{36}", app):
                refuse("unexpected warehouse access, review the direct grants")
            receipt = _stopped_warehouse_grant(client, core["catalog"], environment, installed["workspace_id"],
                                               wid, app, core["eval_application_id"])
        def stamp(acl):
            return hashlib.sha256(json.dumps(sorted(acl), separators=(",", ":")).encode()).hexdigest()

        return {"warehouse_id": wid, "current": stamp(observed), "desired": stamp(desired), "cleanup": receipt}
    except Exception as error:
        refuse(f"could not verify the approved warehouse permissions ({type(error).__name__})")


def study_core_copy(core: Path, work: Path, groups: dict[str, str]) -> Path:
    """Keep core's relative includes and workspace root intact. The evals wheel still reads the original MANIFEST."""
    folder = shutil.copytree(core, work / "study" / "bundles" / "core")
    # The checked-in template ends with the command center permission. Append to that list in place, retaining every
    # original byte and substitution. Fail closed on template drift instead of relying on DAB sequence merge behavior.
    path = folder / "resources/sql_warehouses.yml"
    original = path.read_bytes()
    end = b"\n        - level: CAN_USE\n          group_name: ${var.command_center_group}\n"
    if not original.endswith(end) or original.count(end) != 1:
        refuse("cap-evals warehouse permissions template changed, cannot append study groups safely")
    extra = "".join(f"        - level: CAN_USE\n          group_name: {name}\n" for name in sorted(groups))
    path.write_bytes(original + extra.encode("ascii"))
    return folder


def parsed(out: str, what: str) -> dict:
    """A command's JSON reply, or a named refusal: a reply that can't be read stops the run."""
    try:
        reply = json.loads(out)
    except json.JSONDecodeError:
        refuse(f"{what} gave no JSON, so the run stops")
    if not isinstance(reply, dict):
        refuse(f"{what} gave JSON that isn't an object, so the run stops")
    return reply


def bundle_plan(out: str, what: str) -> tuple[dict[str, int], list[str]]:
    """A `bundle plan -o json`'s counts per action, and every change (each action but skip) as "<action> <key>". Only `plan` is read:
    a first plan has no lineage or serial, and its `plan` may be {}. Keys and actions only, never values."""
    plan = parsed(out, what).get("plan")
    if not isinstance(plan, dict):
        refuse(f"{what} has no plan, so the run stops")
    counts: dict[str, int] = {}
    changes = []
    for key, entry in sorted(plan.items()):
        action = entry.get("action") if isinstance(entry, dict) else None
        if action not in BUNDLE_ACTIONS:
            refuse(f"{what}: {key} has action {action!r}, which cap-deploy doesn't know: stopping, not guessing")
        counts[action] = counts.get(action, 0) + 1
        if action != "skip":
            changes.append(f"{action} {key}" + (" (state only)" if entry.get("gone") or entry.get("state_only") else ""))
    return counts, changes


def bundle_stage(bundle: str, mode: str, kit: Path, target: str, variables: dict, client, host: str, bindir: Path, home: Path, work: Path,
                 runner, planned: dict | None = None, approved: dict | None = None, upgrade: bool = False,
                 tally: dict | None = None, drift_out: list[str] | None = None, study_groups: dict[str, str] | None = None,
                 recheck_warehouse=None) -> str:
    """One bundle, validated and planned; in bootstrap mode also deployed and re-planned. Returns the failed step, or "".

    Bootstrap mode, after the plan:
    - **The plan may only create** (or leave a resource as it is): a first deploy creates, and the same release deployed again leaves
      everything alone. Anything else is refused before the deploy, naming each key and action:
      - a delete or recreate, whatever the resource type, a state-only one included. For jobs, apps, SQL warehouses, experiments,
        model services and alerts this is the only guard: the CLI's own approval check covers schemas, volumes, pipelines, dashboards,
        Postgres objects, Genie spaces and a few more (bundle/phases/deploy.go:31-78 @v1.26.0);
      - an update, update_id or resize: the workspace differs from the release, which a bootstrap doesn't settle.
    - **Nothing to create, nothing deployed:** no deploy and no re-plan run.
    - **Otherwise that saved plan is deployed** (`deploy --plan`), never a new one, and without --auto-approve: the CLI then refuses a
      plan the state has moved past (its lineage or serial, bundle/direct/bundle_plan.go:46-69) and, unable to prompt, any destructive
      action in its tracked groups. It checks the plan before it takes the deployment lock, not under it, so one bootstrap runs at a
      time, and cap-deploy never passes --force-lock (a lock it can't take fails the deploy).
    - `deploy --plan` skips the build and the pre-deploy checks (cmd/bundle/utils/process.go:277-283); files are uploaded from the
      release folder, which nothing changes during a run.
    - **The re-plan must be all skip;** anything else fails the stage, listing it.

    Apply mode (PR-2b-3a) goes the same way, with one difference: the plan may hold only what the approved envelope (`approved`) holds
    for this bundle (envelope.outside), whatever the action. Anything outside stops the run before this stage writes. An `upgrade` (an
    apply that moves the release, PR-2b-3a-2) deploys even a plan of nothing but skips: a plan lists resources, never files, and a
    deploy uploads the bundle's files before it applies the plan (bundle/phases/deploy.go:188-214 @v1.26.0), so the bundle's root
    holds the release the approver signed, the command center's source included."""
    folder = kit / "bundles" / bundle
    if bundle == "core" and study_groups:
        folder = study_core_copy(folder, work, study_groups)

    def cli(step: str, *args: str) -> tuple[int, str]:
        token = mint(client)
        rc, out, err = runner(["databricks", "bundle", *args, "-t", target], clean_env(bindir, home, host, token, variables), folder)
        if rc:
            say(step, ok=False, rc=rc, tail=scrub(out + err, [token])[-30:])
        return rc, out

    if cli(f"{bundle}_validate", "validate", "--strict")[0]:
        return f"{bundle}_validate"
    say(f"{bundle}_validate", ok=True)
    rc, out = cli(f"{bundle}_plan", "plan", "-o", "json")
    if rc:
        return f"{bundle}_plan"
    counts, planned_changes = bundle_plan(out, f"{bundle}'s plan")
    if tally is not None:  # the run's ci_runs row for this stage (record_ci_runs): what its first plan showed
        tally.update(plan_numbers(counts))
    drift = changes.report_bundle_plan_drift(bundle, out)
    if drift_out is not None:
        drift_out.extend(drift)
    destructive = [c for c in planned_changes if c.split(" ", 1)[0] in BUNDLE_DESTRUCTIVE]
    say(f"{bundle}_plan", ok=True, plan=counts, changes=planned_changes, destructive=destructive,
        **({"remote_drift": drift} if drift else {}))
    if mode == "plan":
        if planned is not None:  # --change: the envelope's pairs for this stage (PR-2b-2)
            planned[bundle] = envelope.bundle_pairs(planned_changes)
        return ""
    if mode == "apply":
        beyond = envelope.outside(approved, bundle, envelope.bundle_pairs(planned_changes))
        if beyond:
            drift_note = f" Remote drift outside the kit: {'; '.join(drift)}." if drift else ""
            refuse(f"{bundle}: the plan goes beyond the approved envelope: {'; '.join(beyond)}.{drift_note} Nothing in this stage was written: plan the "
                   "change again, and approve that plan")
    others = [c for c in planned_changes if c.split(" ", 1)[0] != "create"] if mode != "apply" else []
    if others:
        refuse(f"{bundle}: a bootstrap's plan only creates. Unexpected: {others[0]}" + (f" (and {len(others) - 1} more)" if len(others) > 1 else "")
               + f". All of them: {'; '.join(others)}. A delete or recreate is never expected from a first deploy or the same release "
               "again, and an update means the workspace differs from the release")
    # Even when core skips deployment, later stages can grant access to these names.
    for name, gid in (study_groups or {}).items():
        if study_group_id(client, name) != gid:
            refuse(f"{name} changed identity during the core plan")
    if recheck_warehouse:
        recheck_warehouse()
    if not planned_changes and not upgrade:
        say(f"{bundle}_deploy", ok=True, skipped="nothing to create")
        return ""
    saved = work / f"{bundle}.plan.json"
    saved.write_text(out, encoding="utf-8")  # the same text the reader checked; `deploy --plan` decodes it as JSON (UTF-8)
    if cli(f"{bundle}_deploy", "deploy", "--plan", str(saved))[0]:
        return f"{bundle}_deploy"
    say(f"{bundle}_deploy", ok=True, **({} if planned_changes else {"files_only": "upgrade, plan all skip"}))
    rc, out = cli(f"{bundle}_replan", "plan", "-o", "json")
    if rc:
        return f"{bundle}_replan"
    counts, planned_changes = bundle_plan(out, f"{bundle}'s re-plan")
    say(f"{bundle}_replan", ok=not planned_changes, plan=counts, changes=planned_changes)
    return f"{bundle}_replan" if planned_changes else ""


def app_ready(client, host: str, bindir: Path, home: Path, kit: Path, variables: dict, runner) -> str:
    """After admin's bootstrap stage, the app read back: its compute ACTIVE and its active deployment SUCCEEDED from the bundle's own
    synced source. A first deploy creates the app, starts it and deploys its code (`lifecycle.started: true`), but the CLI saves the
    app's state before the code deploy runs (bundle/direct/apply.go:93-108 @v1.26.0). So a first deploy whose code failed leaves an app
    in state with no deployment, and every later plan is all skip: the plan can't show it. Returns the failed step, or ""."""
    token = mint(client)
    rc, out, err = runner(["databricks", "apps", "get", ADMIN_APP, "-o", "json"], clean_env(bindir, home, host, token), kit)
    if rc:
        say("admin_app", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:])
        return "admin_app"
    app = parsed(out, f"apps get {ADMIN_APP}")
    deployment = app.get("active_deployment") or {}
    expected = f"{variables.get('kit_folder')}/.bundle/{ADMIN_APP}/{variables.get('environment')}/{ADMIN_APP_SOURCE}"
    found = {"compute": (app.get("compute_status") or {}).get("state"), "deployment": (deployment.get("status") or {}).get("state"),
             "source_is_the_bundles": deployment.get("source_code_path") == expected}
    ok = found == {"compute": "ACTIVE", "deployment": "SUCCEEDED", "source_is_the_bundles": True}
    say("admin_app", ok=ok, **found)
    if not ok:
        say("admin_app_fix", reason=f"{ADMIN_APP} isn't running a deployment of the bundle's own source ({expected}): its first code deploy "
                                     "failed, or it was stopped. Read its deployment logs, then delete the app and run the bootstrap again: "
                                     "a bundle resource that's gone remotely plans as a create (bundle/direct/bundle_plan.go:372-376 "
                                     "@v1.26.0), which the bootstrap allows")
    return "" if ok else "admin_app"


def _parse_iso_utc(value: object) -> float | None:
    """Parse an ISO-8601 UTC timestamp string (accepting trailing 'Z' on Python 3.10+) into epoch seconds, or None."""
    if not isinstance(value, str) or not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _get_admin_app(client) -> tuple[bool, dict | None, str | None]:
    """Read GET /api/2.0/apps/cap-admin via the SDK client. Returns (ok, app_dict, error_class) without leaking error bodies."""
    try:
        resp = client.api_client.do("GET", f"/api/2.0/apps/{ADMIN_APP}")
    except Exception as error:
        return False, None, type(error).__name__
    if not isinstance(resp, dict):
        return False, None, "TypeError"
    return True, resp, None


def _pending_stuck_seconds(pending: dict, now_wall: float) -> int | None:
    """Seconds since pending_deployment's update_time (or create_time if update_time is absent), clamped at 0, or None."""
    ts = _parse_iso_utc(pending.get("update_time") or pending.get("create_time"))
    return max(0, int(now_wall - ts)) if ts is not None else None


def _wedge_fix(change_id: str, plan_run: str | None) -> str:
    """Exact operator recovery instructions for a wedged cap-admin deployment (never auto-stop the app)."""
    run_part = f", plan_run={plan_run}" if plan_run else ""
    return (
        f"Run `databricks apps stop {ADMIN_APP}`, wait for the app to stop, then re-run `ops/recovery.py` "
        f"with mode=apply, change={change_id}{run_part} (naming change_id={change_id}{run_part}) — "
        "nothing already applied is undone and only the command center's code step will resume."
    )


def _new_succeeded_deployment(app: dict, expected: str, before_ok: bool, before_dep_id: str | None,
                              observed_pending_id: str | None) -> dict | None:
    """Return active_deployment only if it is a NEW SUCCEEDED deployment of expected (with no IN_PROGRESS pending_deployment).
    Guards against mistaking the previous release's active_deployment (same source_code_path) for the new deployment."""
    pending = app.get("pending_deployment")
    if isinstance(pending, dict) and (pending.get("status") or {}).get("state") == "IN_PROGRESS":
        return None
    dep = app.get("active_deployment")
    if not isinstance(dep, dict):
        return None
    dep_id = dep.get("deployment_id")
    if (dep.get("status") or {}).get("state") != "SUCCEEDED" or dep.get("source_code_path") != expected:
        return None
    if not isinstance(dep_id, str) or not dep_id:
        return None
    if before_ok and before_dep_id and dep_id == before_dep_id:
        return None
    if observed_pending_id:
        return dep if dep_id == observed_pending_id else None
    return dep if before_ok else None


def admin_code(client, host: str, bindir: Path, home: Path, kit: Path, target: str, variables: dict, runner, path: str,
               release: str, change_id: str, plan_run: str | None = None, *, now=time.time, clock=time.monotonic,
               sleep=time.sleep) -> bool:
    """admin_code_step, whose every way out is a step: a refusal inside it (an unreadable reply or record) or an error becomes ok false,
    so the run still ends with its `done` line saying the change stands applied (the verifier)."""
    try:
        return admin_code_step(client, host, bindir, home, kit, target, variables, runner, path, release, change_id,
                               plan_run=plan_run, now=now, clock=clock, sleep=sleep)
    except SystemExit:  # refuse() printed its reason as a `refused` step
        say("admin_code", ok=False, reason=f"{ADMIN_APP}'s code step stopped at the refusal above: {ADMIN_APP} may still run the previous "
                                           "release's code")
    except Exception as error:  # the class only: an SDK error's text can carry a response body
        say("admin_code", ok=False, reason=f"{ADMIN_APP}'s code step failed ({type(error).__name__}): {ADMIN_APP} may still run the "
                                           "previous release's code")
    return False


def admin_code_step(client, host: str, bindir: Path, home: Path, kit: Path, target: str, variables: dict, runner, path: str,
                    release: str, change_id: str, plan_run: str | None = None, *, now=time.time, clock=time.monotonic,
                    sleep=time.sleep) -> bool:
    """An upgrade's last step (the owner's decision, 2026-11-28): the command center runs the code of the release the approver signed.
    A deploy ships an app's code only when the app's settings change, so `bundle run cap_admin` deploys it from the bundle's source, which
    the admin stage just uploaded (`bundle run` uploads nothing: bundle/run/app.go:136-142 @v1.26.0). Pre-checks for a pending deployment
    already stuck >= 10 min (fails fast with stop + recovery apply instructions, never auto-stopping cap-admin). If `bundle run cap_admin`
    exits non-zero (e.g., WaitGetDeploymentAppSucceeded halting on a single GetDeployment error), polls GET /api/2.0/apps/cap-admin boundedly
    (tolerating transient API errors) and accepts recovery only when a NEW deployment_id SUCCEEDs from the bundle's source. Then the record
    says so (ADMIN_CODE, a time), read again first: it must still name this release and change, with the step owed. It runs after the record
    moved, so a failure undoes nothing: the step says so (ok false, with the reason), the run fails (the owner: the Job run reads FAILED),
    and the step stays owed, so the same apply run again resumes it alone. Returns whether it passed."""
    stale = f"{ADMIN_APP} still runs the previous release's code"
    expected = f"{variables.get('kit_folder')}/.bundle/{ADMIN_APP}/{variables.get('environment')}/{ADMIN_APP_SOURCE}"
    run_field = {"plan_run": plan_run} if plan_run else {}

    before_ok, before_app, _ = _get_admin_app(client)
    before_dep_id = ((before_app or {}).get("active_deployment") or {}).get("deployment_id") if before_ok else None
    if before_ok and isinstance((before_app or {}).get("pending_deployment"), dict):
        pending = before_app["pending_deployment"]
        p_state = (pending.get("status") or {}).get("state")
        if p_state == "IN_PROGRESS":
            stuck_s = _pending_stuck_seconds(pending, now())
            if stuck_s is not None and stuck_s >= ADMIN_CODE_WEDGE_SECONDS:
                p_id = pending.get("deployment_id") or ""
                p_msg = str((pending.get("status") or {}).get("message") or "")[:200]
                say("admin_code", ok=False, wedged=True, deployment_id=p_id, state=p_state, message=p_msg,
                    stuck_seconds=stuck_s, change_id=change_id, **run_field,
                    reason=f"{ADMIN_APP} pending deployment {p_id or '(unknown)'} has been IN_PROGRESS without updating for "
                           f"{stuck_s // 60} min ({p_msg or 'no status message'}): {stale}",
                    fix=_wedge_fix(change_id, plan_run))
                return False

    token = mint(client)
    rc, out, err = runner(["databricks", "bundle", "run", "cap_admin", "-t", target], clean_env(bindir, home, host, token, variables),
                          kit / "bundles" / "admin")
    recovered_deployment: dict | None = None
    if rc:
        ok_after, app_after, _ = _get_admin_app(client)
        if not ok_after or not app_after:
            say("admin_code", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:], reason=f"bundle run cap_admin failed: {stale}")
            return False
        recovered_deployment = _new_succeeded_deployment(app_after, expected, before_ok, before_dep_id, None)
        if recovered_deployment is not None:
            say("admin_code_poll", ok=True, recovered=True, deployment_id=recovered_deployment.get("deployment_id"))
        else:
            pending = app_after.get("pending_deployment") if isinstance(app_after.get("pending_deployment"), dict) else {}
            p_state = (pending.get("status") or {}).get("state")
            p_id = pending.get("deployment_id") or ""
            p_msg = str((pending.get("status") or {}).get("message") or "")[:200]
            if p_state == "FAILED":
                say("admin_code", ok=False, rc=rc, deployment_id=p_id, state="FAILED", message=p_msg,
                    tail=scrub(out + err, [token])[-10:],
                    reason=f"{ADMIN_APP} deployment {p_id or '(unknown)'} failed ({p_msg or 'no status message'}): {stale}; "
                           "inspect the app's deployment logs before retrying")
                return False
            if p_state != "IN_PROGRESS":
                say("admin_code", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:], reason=f"bundle run cap_admin failed: {stale}")
                return False
            observed_pending_id = p_id or None
            poll_started = clock()
            last_update = pending.get("update_time") or pending.get("create_time")
            last_progress_mono = poll_started
            consecutive_errors = 0
            while True:
                wall_stuck = _pending_stuck_seconds(pending, now())
                mono_stuck = max(0, int(clock() - last_progress_mono))
                stuck_s = max(v for v in (wall_stuck, mono_stuck) if v is not None)
                if stuck_s >= ADMIN_CODE_WEDGE_SECONDS or (clock() - poll_started) >= ADMIN_CODE_POLL_CAP:
                    say("admin_code", ok=False, wedged=True, deployment_id=p_id, state=p_state, message=p_msg,
                        stuck_seconds=stuck_s, change_id=change_id, **run_field,
                        reason=f"{ADMIN_APP} pending deployment {p_id or '(unknown)'} stuck IN_PROGRESS for {stuck_s // 60} min "
                               f"({p_msg or 'no status message'}): {stale}",
                        fix=_wedge_fix(change_id, plan_run))
                    return False
                sleep(ADMIN_CODE_POLL_INTERVAL)
                ok_poll, app_poll, err_poll = _get_admin_app(client)
                if not ok_poll or not app_poll:
                    consecutive_errors += 1
                    if consecutive_errors > ADMIN_CODE_MAX_POLL_ERRORS:
                        say("admin_code", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:],
                            reason=f"bundle run cap_admin failed and app polling stopped after {consecutive_errors} consecutive errors "
                                   f"({err_poll}): {stale}")
                        return False
                    if (clock() - poll_started) >= ADMIN_CODE_POLL_CAP:
                        say("admin_code", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:],
                            reason=f"bundle run cap_admin failed and app polling timed out after transient errors ({err_poll}): {stale}")
                        return False
                    continue
                consecutive_errors = 0
                dep = _new_succeeded_deployment(app_poll, expected, before_ok, before_dep_id, observed_pending_id)
                if dep is not None:
                    recovered_deployment = dep
                    say("admin_code_poll", ok=True, recovered=True, deployment_id=dep.get("deployment_id"))
                    break
                pending = app_poll.get("pending_deployment") if isinstance(app_poll.get("pending_deployment"), dict) else {}
                p_state = (pending.get("status") or {}).get("state")
                p_id = pending.get("deployment_id") or p_id
                p_msg = str((pending.get("status") or {}).get("message") or "")[:200]
                if p_state == "FAILED":
                    say("admin_code", ok=False, rc=rc, deployment_id=p_id, state="FAILED", message=p_msg,
                        tail=scrub(out + err, [token])[-10:],
                        reason=f"{ADMIN_APP} deployment {p_id or '(unknown)'} failed ({p_msg or 'no status message'}): {stale}; "
                               "inspect the app's deployment logs before retrying")
                    return False
                if p_state != "IN_PROGRESS":
                    say("admin_code", ok=False, rc=rc, deployment_id=p_id, tail=scrub(out + err, [token])[-10:],
                        reason=f"bundle run cap_admin failed and pending deployment {p_id or '(unknown)'} ended without replacing the "
                               f"active deployment: {stale}")
                    return False
                if pending.get("deployment_id") and not observed_pending_id:
                    observed_pending_id = pending["deployment_id"]
                cur_update = pending.get("update_time") or pending.get("create_time")
                if cur_update and cur_update != last_update:
                    last_update = cur_update
                    last_progress_mono = clock()

    if recovered_deployment is not None:
        deployment = recovered_deployment
    else:
        token = mint(client)
        rc, out, err = runner(["databricks", "apps", "get", ADMIN_APP, "-o", "json"], clean_env(bindir, home, host, token), kit)
        if rc:
            say("admin_code", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:], reason=f"{ADMIN_APP} can't be read back after its run")
            return False
        deployment = parsed(out, f"apps get {ADMIN_APP}").get("active_deployment") or {}
    found = {"deployment": (deployment.get("status") or {}).get("state"), "source_is_the_bundles": deployment.get("source_code_path") == expected}
    ok = found == {"deployment": "SUCCEEDED", "source_is_the_bundles": True}
    say("admin_code", ok=ok, **found, **({} if ok else {"reason": f"its active deployment isn't a successful one of {expected}: {stale}"}))
    if not ok:
        return False
    unrecorded = f"{ADMIN_APP} runs the new code, and the record doesn't say so: run the same apply again, which deploys it again and records it"
    try:  # the code is deployed: a failure from here on is the record's, and says so
        now_rec = read_record(client, path)
        if now_rec is None or now_rec["release"] != release or now_rec.get(APPLIED_CHANGE) != change_id or ADMIN_CODE not in now_rec \
                or now_rec[ADMIN_CODE] is not None:
            say("install_record", ok=False, path=path, reason=f"the record changed during this run: {unrecorded}")
            return False
        stamp = utc_now()
        write_record(client, path, {**now_rec, ADMIN_CODE: stamp}, overwrite=True)  # it reads the record back, equal, or refuses
    except (SystemExit, Exception) as error:
        say("install_record", ok=False, path=path, reason=f"the record couldn't be marked ({type(error).__name__}): {unrecorded}")
        return False
    say("install_record", path=path, admin_code_at=stamp, written=True)
    return True


# Terraform's people and groups who need USE_CATALOG on the adopter's catalog (output "catalog_users"). Terraform grants none: a
# databricks_grant is authoritative for its principal, and its create removed the scratch admin's ALL_PRIVILEGES and MANAGE there
# (provider catalog/resource_grant.go:19-89 @1.140.0; PR-2a-6). Its old instances are forgotten (a removed block), never destroyed.
CATALOG_USERS_OUTPUT = "catalog_users"
CATALOG_USERS = "databricks_grant.catalog_users"


def planned_catalog_users(show: dict) -> list[str]:
    """The saved plan's output catalog_users: known at plan time, since it's only kit.yaml's lists minus the kit SPs."""
    value = (((show.get("planned_values") or {}).get("outputs") or {}).get(CATALOG_USERS_OUTPUT) or {}).get("value")
    if not isinstance(value, list) or not all(isinstance(p, str) and p for p in value):
        refuse(f"terraform plan: output {CATALOG_USERS_OUTPUT} isn't a list of principals, so who needs USE_CATALOG can't be read")
    return value


HISTORY = "/api/2.0/sql/history/queries"
ERROR_CLASS = re.compile(r"^\[([A-Z0-9_.]+)\]")
CREATED = re.compile(r"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([`\w.-]+)", re.I)


def now_ms() -> int:
    return int(time.time() * 1000)


def failed_statements(client, since_ms: int) -> None:
    """After a failed apply, the warehouse's own errors (gap 82). The provider says only "statement failed to execute: FAILED" for a
    table it couldn't create, so cap-deploy reads its own FAILED statements since that apply started from query history, on any
    warehouse (cap-ci's ID and the window are narrow enough, and Terraform's warehouse is kit.yaml's top-level one, not a bundle's):
    each one's statement type, the table or view it created, and the error's class, or its first line when it has none. Never the
    statement's text; an error's first line can quote the kit's own DDL. Nothing here stops the run: any failure, a page of the
    wrong shape included, is shown by class, and the retry or the stop comes next. One page of 50, newest first: `more` says
    there were others."""
    try:
        me = client.current_user.me().id
        if not me:  # without it the filter would drop away (requests leaves out a None) and read others' statements
            say("terraform_failed_statements", ok=False, reason="this run's user ID can't be read, so query history isn't read")
            return
        page = client.api_client.do("GET", HISTORY, query={
            "filter_by.user_ids": me, "filter_by.statuses": "FAILED", "filter_by.query_start_time_range.start_time_ms": since_ms,
            "filter_by.query_start_time_range.end_time_ms": now_ms(), "max_results": 50}) or {}
        found: list[dict] = []
        for q in page.get("res") or []:
            message = str(q.get("error_message") or "").strip()
            name, cls = CREATED.match(str(q.get("query_text") or "")), ERROR_CLASS.match(message)
            found.append({"type": q.get("statement_type"), "object": name[1] if name else None,
                          **({"error": cls[1]} if cls else {"message": message.splitlines()[0][:200] if message else None})})
        more = bool(page.get("has_next_page"))
    except Exception as error:  # the class only: an SDK error's text can carry a response body
        say("terraform_failed_statements", ok=False, reason=f"query history can't be read: {type(error).__name__}")
        return
    say("terraform_failed_statements", ok=True, count=len(found), statements=found, **({"more": True} if more else {}),
        **({} if found else {"note": "none: the failure may not be a SQL statement's (the apply's tail above says), or query "
                                     "history hasn't caught up"}))


def catalog_access(client, catalog: str, principals: list[str], write: bool) -> bool:
    """USE_CATALOG on the adopter's catalog for each of Terraform's catalog_users, added only where it's missing and never removed:
    one PATCH whose changes only `add`. What a principal holds counts its groups and the catalog's parents (the effective-permissions
    API), and ALL_PRIVILEGES counts. cap-ci can grant it: it holds MANAGE on the catalog (catalog_ci). Plan mode only reads."""
    from databricks.sdk.errors import DatabricksError

    def has(principal: str) -> bool:
        reply = client.api_client.do("GET", f"/api/2.1/unity-catalog/effective-permissions/catalog/{catalog}",
                                     query={"principal": principal}) or {}
        held = {p.get("privilege") for a in reply.get("privilege_assignments") or [] for p in a.get("privileges") or []}
        return bool(held & {"USE_CATALOG", "ALL_PRIVILEGES"})

    reading = None  # the principal being read when an error comes, for the stop's reason
    try:
        missing, already = [], []
        for reading in principals:
            (already if has(reading) else missing).append(reading)
        reading = None
        if not missing or not write:
            say("catalog_access", ok=True, catalog=catalog, already=already, **({"would_grant": missing} if missing else {}))
            return True
        client.api_client.do("PATCH", f"/api/2.1/unity-catalog/permissions/catalog/{catalog}",
                             body={"changes": [{"principal": p, "add": ["USE_CATALOG"]} for p in missing]})
        still = []
        for reading in missing:
            if not has(reading):
                still.append(reading)
    except DatabricksError as error:  # the class only: an SDK error's text can carry a response body
        why = f"{reading}'s privileges on {catalog} can't be read" if reading else f"USE_CATALOG on {catalog} can't be granted"
        say("catalog_access", ok=False, catalog=catalog, reason=f"{why} ({type(error).__name__})")
        return False
    say("catalog_access", ok=not still, catalog=catalog, granted=[p for p in missing if p not in still], already=already,
        **({"still_missing": still, "reason": "granted, and still missing on reading back"} if still else {}))
    return not still


def terraform_changes(show: dict) -> dict[str, str | None]:
    """A saved plan's action per address (None: nothing happens to it). An action Terraform names that cap-deploy doesn't know stops the
    run."""
    changes: dict[str, str | None] = {}
    for change in show.get("resource_changes", []):
        actions = tuple(change.get("change", {}).get("actions", []))
        if actions not in TF_ACTIONS:
            refuse(f"terraform plan: {change.get('address')} has actions {list(actions)}, which cap-deploy doesn't know: stopping, not guessing")
        changes[change["address"]] = TF_ACTIONS[actions]
    return changes


def terraform_summary(show: dict) -> tuple[dict[str, int], list[str]]:
    """A saved plan's counts per action, and the deletes, replaces and forgets by address (the bootstrap refuses those)."""
    return change_counts(terraform_changes(show))


def change_counts(changes: dict[str, str | None]) -> tuple[dict[str, int], list[str]]:
    counts: dict[str, int] = {}
    for kind in changes.values():
        if kind:
            counts[kind] = counts.get(kind, 0) + 1
    return counts, sorted(f"{kind} {address}" for address, kind in changes.items() if kind in DESTRUCTIVE)


# A plan's actions as the ci_runs rows count them: a replace (Terraform) or recreate (a bundle) is one add and one delete, and a forget
# (state only: the object stays, Terraform stops managing it) is a change, so the drift check counts it. A data source's read is none.
PLAN_ADDS = {"create", "recreate", "replace", "forget_and_create"}
PLAN_CHANGES = {"update", "update_id", "resize", "forget", "forget_and_create"}
PLAN_DELETES = {"delete", "recreate", "replace"}


def plan_numbers(counts: dict[str, int]) -> dict[str, int]:
    return {"add": sum(n for kind, n in counts.items() if kind in PLAN_ADDS), "change": sum(n for kind, n in counts.items() if kind in PLAN_CHANGES),
            "delete": sum(n for kind, n in counts.items() if kind in PLAN_DELETES)}


def terraform_stage(kit: Path, environment: str, ci: str, client, host: str, bindir: Path, home: Path, work: Path, runner,
                    mode: str = "plan", dry_run: bool = False, record_at: str | None = None, release: str | None = None,
                    record: dict | None = None, catalog: str | None = None, planned_pairs: dict | None = None,
                    approved: dict | None = None, approvers: str | None = None, tally: dict | None = None,
                    ran: list[dict] | None = None) -> bool:
    """infra/terraform/workspace against the environment's state: init, plan -out, show -json. In bootstrap mode it goes on:
    - **the plan may only create** (or read a data source, or leave a resource alone): the state is a new environment's, so an update,
      delete, replace or forget means it isn't. They're refused before the apply, by address;
    - **that saved plan is applied** (`apply <planfile>`: Terraform refuses a saved plan the state has moved past). The plan holds no
      ephemeral value, so the token comes from the environment again;
    - **one creates-only retry** if the apply fails (clean room 3: the six managed tables failed with only "statement failed to execute",
      and a second apply made them): a new plan, applied only if every change is a create, or a replace, at an address the first plan
      created. A replace there is this run's own partial object, which Terraform taints when a provider saved one on a failed create
      (terraform v1.17.1 node_resource_apply_instance.go:293-338): nothing that existed before the run can be deleted. A retry plan with
      nothing to create applies nothing;
    - **a failed apply's errors from the warehouse:** after each apply Terraform ran and that failed, cap-ci's FAILED statements
      since it started, from query history, with their error class (gap 82: the provider shows none);
    - **then the plan must show no changes** (`plan -detailed-exitcode` exits 0), whatever happened before, a run with nothing to
      create included.
    - **a coding-agent config already published** and not in state is imported first (docs/quickstart.md step 4's import), and its
      `update` is the one change besides a create the plan may hold, whichever run imported it: the kit's config replaces it
      (Austin's rule). Nothing else may be updated.
    - **the install record** (`record_at`) says an apply started, just before the first one (mark_terraform_apply).
    In remove mode `record` is the install record read before any stage: with TF_APPLY null, a missing state, or a missing state
    project, is one Terraform never wrote, and the stage is skipped.

    Apply mode (PR-2b-3a) goes as bootstrap does, but the plan may hold only what the approved envelope (`approved`) holds for this
    stage, whatever the action (envelope.outside), and nothing is imported. The retry stays creates-only, at addresses the first plan
    created. approvals-table mode plans only APPROVALS_TARGETS (`-target`, the one exception: an install from before 2b-1b has no
    approvals table, and only an apply can create one) and must find exactly their creates, nothing else at any address; then
    `approvers` (the group) gets its add-only USE_CATALOG."""
    never_applied = record is not None and TF_APPLY in record and record[TF_APPLY] is None

    def fresh() -> dict | None:
        """The record read again just before a skip: a bootstrap that marked it since main read it has an apply going, or done. One
        that names another release or environment now (re-pointed during this run) gives no skip."""
        now = read_record(client, record_at) if record_at else record
        if now is not None and (now["release"], now["environment"]) != (record["release"], record["environment"]):
            say("install_record", ok=False, path=record_at, reason="the record changed during this run: it no longer names this run's "
                "release and environment, so it can't say Terraform never applied")
            return None
        return now

    def says_never_applied(r: dict | None) -> bool:
        return r is not None and TF_APPLY in r and r[TF_APPLY] is None

    if mode == "remove" and never_applied and not project_exists(client) and says_never_applied(fresh()):
        say("terraform_never_applied", ok=True, reason="no state project (core never made it), and the install record says Terraform "
            "never applied", dry_run=dry_run)
        return True
    token = mint(client)
    rc, out, err = runner(["databricks", "postgres", "get-endpoint", TFSTATE_ENDPOINT, "-o", "json"], clean_env(bindir, home, host, token), kit)
    if rc:
        say("terraform_state", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:])
        return False
    state_host = parsed(out, "postgres get-endpoint").get("status", {}).get("hosts", {}).get("host")
    if not state_host:
        refuse(f"the state endpoint {TFSTATE_ENDPOINT} has no host: has bundles/core created the cap-tfstate project?")
    say("terraform_state", ok=True, host=state_host, schema=f"cap_workspace_{environment}")
    plugins, plan_file = work / "plugins", work / "tfplan"
    plugins.mkdir()

    def tf(step: str, cmd: list[str]) -> tuple[int, str, str, list[str]] | None:
        """One terraform command with a token and a Lakebase credential asked for just before it: its exit code, stdout, stderr and
        the secrets to scrub from anything printed. None if there's no credential."""
        token = mint(client)
        rc, out, err = runner(["databricks", "postgres", "generate-database-credential", TFSTATE_ENDPOINT, "-o", "json"],
                              clean_env(bindir, home, host, token), kit)
        credential = parsed(out, "postgres generate-database-credential").get("token") if rc == 0 else None
        if not credential:
            say(f"terraform_{step}", ok=False, reason="no Lakebase credential", tail=scrub(out + err, [token])[-10:])
            return None
        env = {**clean_env(bindir, home, host, token), "TF_VAR_environment": environment, "TF_VAR_ci_token": token,
               "PGPASSWORD": credential, "PG_CONN_STR": f"postgres://{ci}@{state_host}:5432/databricks_postgres?sslmode=verify-full",
               "TF_PLUGIN_CACHE_DIR": str(plugins)}
        rc, out, err = runner(cmd, env, kit / TERRAFORM)
        return rc, out, err, [token, credential]

    targets = [f"-target={t}" for t in APPROVALS_TARGETS] if mode == "approvals-table" else []

    def plan(step: str, out_file: Path | None, destroy: bool = False) -> int | None:
        """plan -detailed-exitcode: 0 no changes, 2 changes, None an error (reported)."""
        cmd = ["terraform", "plan", "-input=false", "-no-color", "-lock-timeout=120s", "-detailed-exitcode"] + (["-destroy"] if destroy else [])
        cmd += targets
        done = tf("plan", cmd + ([f"-out={out_file}"] if out_file else []))
        if done is None:
            return None
        rc, out, err, secrets = done
        if rc not in (0, 2):
            say(f"terraform_{step}", ok=False, rc=rc, tail=scrub(out + err, secrets)[-30:])
            return None
        # Only the summary line: a plan's text shows changed resources' attributes, the part of its output most likely to grow.
        summary = [line for line in scrub(out, secrets) if line.startswith(("Plan: ", "No changes"))][-1:]
        say(f"terraform_{step}", ok=True, changes=rc == 2, summary=summary)
        return rc

    planned: dict[str, dict] = {}  # each show's parsed plan, for its outputs

    def show(step: str, out_file: Path) -> dict | None:
        done = tf("show", ["terraform", "show", "-json", "-no-color", str(out_file)])
        if done is None:
            return None
        rc, out, err, secrets = done
        if rc:
            say(f"terraform_{step}", ok=False, rc=rc, tail=scrub(out + err, secrets)[-30:])
            return None
        # stdout parsed, never printed: a plan's JSON holds the values it would write
        planned[step] = parsed(out, "terraform show -json (the plan can't be read)")
        changes = terraform_changes(planned[step])
        counts, destructive = change_counts(changes)
        # Addresses and actions only, never values; "unchanged" counts the resources the state already holds as planned.
        say(f"terraform_{step}", plan=counts, unchanged=sum(1 for kind in changes.values() if kind is None), destructive=destructive,
            changes=sorted(f"{kind} {address}" for address, kind in changes.items() if kind))
        return changes

    applied_at: dict[str, int] = {}  # each apply Terraform ran: its start, in ms, for the query history read after a failed one

    def apply(step: str, out_file: Path) -> bool:
        started = now_ms()
        done = tf("apply", ["terraform", "apply", "-input=false", "-no-color", "-lock-timeout=120s", str(out_file)])
        if done is None:  # no Lakebase credential: Terraform never ran, so there's nothing in query history to read
            return False
        applied_at[step] = started
        rc, out, err, secrets = done
        say(f"terraform_{step}", ok=rc == 0, **({} if rc == 0 else {"rc": rc, "tail": scrub(out + err, secrets)[-30:]}))
        return rc == 0

    def state_addresses(step: str, missing_is_empty: bool = False) -> set[str] | None:
        """The state's addresses. A state with no snapshot yet (`state list` exits 1 with errStateNotFound, Terraform 1.17.1
        internal/command/state_list.go) is empty only where the caller says so: the bootstrap's import, before a new environment's first
        apply. A removal stops on it: nothing it could destroy would be named."""
        listed = tf(step, ["terraform", "state", "list", "-no-color"])
        if listed is None:
            return None
        if listed[0] and missing_is_empty and "No state file was found!" in listed[1] + listed[2]:
            return set()
        if listed[0]:
            say(f"terraform_{step}", ok=False, rc=listed[0], tail=scrub(listed[1] + listed[2], listed[3])[-30:])
            return None
        return set(listed[1].split())

    def terraform_remove() -> bool:
        """remove mode: KEPT_IN_PLACE's addresses out of state (`state rm`, which leaves the objects), then `plan -destroy`, which may
        only delete (or read a data source); that saved plan applied; then the state holds no resource. A dry run lists what each
        would take and changes nothing (a destroy plan can't be made before the state rm: prevent_destroy refuses it)."""
        listed = tf("state_list", ["terraform", "state", "list", "-no-color"])
        if listed is None:
            return False
        if listed[0] and "No state file was found!" in listed[1] + listed[2]:
            now = fresh() if never_applied else record
            if says_never_applied(now):
                say("terraform_never_applied", ok=True, reason="no state was ever written, and the install record says Terraform never "
                    "applied", dry_run=dry_run)
                return True
            when = (now or {}).get(TF_APPLY)
            say("terraform_state_list", ok=False, tail=scrub(listed[1] + listed[2], listed[3])[-30:], reason=(
                f"no state, and the install record says an apply started at {when}. If the run stopped before that apply ran, bootstrap "
                "this release through Terraform, then remove; if the state was lost after it, its objects have no state to remove them by"
                if when else "no state, and there's no install record that says Terraform never applied (a record from before cap-deploy "
                "kept that, or none): its objects may exist"))
            return False
        if listed[0]:
            say("terraform_state_list", ok=False, rc=listed[0], tail=scrub(listed[1] + listed[2], listed[3])[-30:])
            return False
        present = set(listed[1].split())
        if dry_run:
            resources = sorted(a for a in present if not a.startswith("data.") and ".data." not in a)
            say("terraform_would", state_rm=sorted(a for a in present if kept(a)),
                destroy=[a for a in resources if not kept(a)], destroy_count=sum(1 for a in resources if not kept(a)))
            return True
        for address in sorted(a for a in present if kept(a)):
            done = tf("state_rm", ["terraform", "state", "rm", "-no-color", "-lock-timeout=120s", address])
            if done is None:
                return False
            say("terraform_state_rm", ok=done[0] == 0, address=address, why=KEPT_IN_PLACE[kept(address)],
                **({} if done[0] == 0 else {"rc": done[0], "tail": scrub(done[1] + done[2], done[3])[-30:]}))
            if done[0]:
                return False
        if plan("destroy_plan", plan_file, destroy=True) is None:
            return False
        changes = show("destroy_summary", plan_file)
        if changes is None:
            return False
        others = sorted(f"{kind} {address}" for address, kind in changes.items() if kind not in (None, "delete", "read"))
        if others:
            refuse(f"terraform: a removal's plan only deletes. Unexpected: {others[0]}" + (f" (and {len(others) - 1} more)" if len(others) > 1 else "")
                   + f". All of them: {'; '.join(others)}")
        if any(kind == "delete" for kind in changes.values()):
            if not apply("destroy_apply", plan_file):
                return False
        else:
            say("terraform_destroy_apply", ok=True, skipped="nothing to delete")
        left = state_addresses("state_after")
        if left is None:
            return False
        left = sorted(a for a in left if not a.startswith("data.") and ".data." not in a)
        say("terraform_state_after", ok=not left, left=left)
        return not left

    def import_config() -> bool | None:
        """The published coding-agent config into this state, if there's one and the state doesn't hold it: True if imported, False if
        nothing to do, None on an error (reported). Only its ID is printed: the config itself names the workspace's models and servers."""
        token = mint(client)
        rc, out, err = runner(["databricks", "api", "get", CONFIG_API, "-o", "json"], clean_env(bindir, home, host, token), kit)
        if rc:
            say("terraform_config", ok=False, rc=rc, tail=scrub(out + err, [token])[-10:])
            return None
        published = parsed(out, f"api get {CONFIG_API}").get("coding_agent_configs") or []
        if not published:
            return False
        if len(published) > 1:
            refuse(f"{len(published)} coding-agent configs are published; the API keeps one per workspace, so this isn't one cap-deploy knows")
        config_id = str(published[0].get("name") or "").rsplit("/", 1)[-1]
        if not config_id:
            refuse("the published coding-agent config has no name to import it by")
        present = state_addresses("state_list", missing_is_empty=True)
        if present is None:
            return None
        if CONFIG_ADDRESS in present:
            return False
        done = tf("import", ["terraform", "import", "-input=false", "-no-color", "-lock-timeout=120s", CONFIG_ADDRESS,
                             json.dumps({"id": f"{CONFIG_API}/{config_id}", "path": CONFIG_API})])
        if done is None:
            return None
        rc, out, err, secrets = done
        say("terraform_import", ok=rc == 0, address=CONFIG_ADDRESS, id=config_id,
            **({} if rc == 0 else {"rc": rc, "tail": scrub(out + err, secrets)[-30:]}))
        return True if rc == 0 else None

    done = tf("init", ["terraform", "init", "-input=false", "-no-color", "-lockfile=readonly",
                       f"-backend-config=schema_name=cap_workspace_{environment}"])
    if done is None:
        return False
    if done[0]:
        say("terraform_init", ok=False, rc=done[0], tail=scrub(done[1] + done[2], done[3])[-30:])
        return False
    say("terraform_init", ok=True)
    if mode == "remove":
        say("catalog_access", kept=True, reason="USE_CATALOG on the adopter's catalog stays: the kit adds it where it's missing and never "
                                                "removes it (a principal may have held it before the kit)", dry_run=dry_run)
        return terraform_remove()
    imported = False
    if mode == "bootstrap":
        imported = import_config()
        if imported is None:
            return False
    if plan("plan", plan_file) is None:
        return False
    changes = show("summary", plan_file)
    if changes is None:
        return False
    if tally is not None:  # the run's ci_runs row for this stage (record_ci_runs): what its plan showed
        tally.update(plan_numbers(change_counts(changes)[0]))
    users = planned_catalog_users(planned["summary"]) if mode != "approvals-table" else [approvers]
    if not catalog:
        refuse("the kit catalog can't be read from bundles/core's variables, so USE_CATALOG on it can't be checked")
    if mode == "approvals-table":
        wanted = {address: kind for address, kind in changes.items() if kind not in (None, "read")}
        ours = {a for a in wanted if a == APPROVALS_TARGETS[0] or a == APPROVALS_TARGETS[1] or a.startswith(APPROVALS_TARGETS[2] + "[")}
        others = sorted(f"{kind} {address}" for address, kind in wanted.items() if address not in ours or kind != "create")
        if others:
            refuse("terraform: approvals-table creates only the approvals table and its two grants, and this plan holds: "
                   f"{'; '.join(others)}. Nothing was applied")
    skill_pairs: list[tuple[str, str]] = []
    track_skills_ci = mode == "apply" and skills_publish.has_configured_skills(kit, environment)
    skills_tally = {"stage": "skills", "conclusion": "failure"}  # no plan counts (NULL in cap_obs.ci_runs)

    def fail_skills(reason: str):
        if track_skills_ci and ran is not None:
            if skills_tally not in ran:
                idx = ran.index(tally) if tally in ran else len(ran)
                ran.insert(idx, skills_tally)
            if tally in ran:
                ran.remove(tally)
        refuse(reason)

    if planned_pairs is not None or mode == "apply":
        plan_skill_digests: dict[str, str] = {}
        try:
            planned_skills, already_skills = skills_publish.plan_skills(
                client, kit, environment, catalog, digests_out=plan_skill_digests
            )
        except skills_publish.SkillPublishError as error:
            if mode == "apply":
                fail_skills(str(error))
            refuse(str(error))
        skill_pairs = skills_publish.envelope_pairs(planned_skills)
        if planned_skills or already_skills:
            say(
                "skills_plan",
                ok=True,
                publish=[p.fqn for p in planned_skills],
                already_published=already_skills,
                digests=plan_skill_digests,
            )
    if mode == "apply":
        beyond = envelope.outside(approved, "terraform", envelope.terraform_pairs(changes) + skill_pairs)
        if beyond:
            msg = (f"terraform: the plan goes beyond the approved envelope: {'; '.join(beyond)}. Nothing in this stage was written: "
                   "plan the change again, and approve that plan")
            if any(item.split(" ", 1)[1].startswith("skills.") for item in beyond if " " in item):
                fail_skills(msg)
            refuse(msg)
    if mode == "plan":
        if planned_pairs is not None:  # --change: the envelope's pairs for this stage (PR-2b-2), UC skill publishes included (Ext 5)
            planned_pairs["terraform"] = sorted(set(envelope.terraform_pairs(changes) + skill_pairs))
        return catalog_access(client, catalog, users, write=False)
    # The config is a singleton the kit replaces (Austin's rule), whichever run imported it: a run that imported it and failed before
    # the apply leaves it in state, and the next must still finish.
    replaced = changes.get(CONFIG_ADDRESS) == "update"
    if replaced:
        say("terraform_config", replaces="the published coding-agent config with the kit's", imported_now=bool(imported))
    # A state from before PR-2a-6 holds catalog_users' grants: the removed block forgets them and leaves the grants. That forget is the
    # only one a bootstrap allows.
    forgets = sorted(address for address, kind in changes.items() if kind == "forget" and kept(address) == CATALOG_USERS)
    if forgets:
        say("terraform_forget", forgets=forgets, why="Terraform no longer manages USE_CATALOG on the adopter's catalog: forgotten from "
                                                     "state, and the grants stay")
    others = sorted(f"{kind} {address}" for address, kind in changes.items()
                    if kind not in (None, "create", "read") and not (replaced and address == CONFIG_ADDRESS) and address not in forgets)
    if mode == "apply":  # inside the envelope, which the approver signed: an update, delete or replace there is approved
        others = []
        changed = {address for address, kind in changes.items() if kind not in (None, "read", "create")}
    else:
        changed = set()
    if others:
        refuse(f"terraform: a bootstrap's plan only creates. Unexpected: {others[0]}" + (f" (and {len(others) - 1} more)" if len(others) > 1 else "")
               + f". All of them: {'; '.join(others)}. The state isn't a new environment's (cap_workspace_{environment})")
    if mode == "apply":
        # Publish approved UC skills AFTER core created cap_skills_{beta,stable} and BEFORE Terraform writes coding-agent-config.json.
        if track_skills_ci and ran is not None and skills_tally not in ran:
            idx = ran.index(tally) if tally in ran else len(ran)
            ran.insert(idx, skills_tally)
        publish_skill_digests: dict[str, str] = {}
        publish_skill_lines: list[str] = []
        try:
            published_skills, skipped_skills = skills_publish.publish_skills(
                client,
                kit,
                environment,
                catalog,
                approved_envelope=approved,
                digests_out=publish_skill_digests,
                lines_out=publish_skill_lines,
            )
        except skills_publish.SkillPublishError as error:
            fail_skills(str(error))
        except BaseException:
            if track_skills_ci and ran is not None and tally in ran:
                ran.remove(tally)
            raise
        if track_skills_ci:
            skills_tally["conclusion"] = "success"
        if published_skills or skipped_skills:
            say(
                "skills_publish",
                ok=True,
                published=published_skills,
                already_published=skipped_skills,
                digests=publish_skill_digests,
                lines=publish_skill_lines
                or [skills_publish.format_published_skill(fqn, publish_skill_digests[fqn]) for fqn in published_skills],
            )
    creates = {address for address, kind in changes.items() if kind == "create"}
    if (creates or replaced or forgets) and record_at and not mark_terraform_apply(client, record_at, release):
        return False
    if not creates and not replaced and not forgets and not changed:
        say("terraform_apply", ok=True, skipped="nothing to create")
    elif not apply("apply", plan_file):
        if "apply" in applied_at:
            failed_statements(client, applied_at["apply"])
        retry_file = work / "tfplan-retry"
        if plan("retry_plan", retry_file) is None:
            return False
        again = show("retry_summary", retry_file)
        if again is None:
            return False
        extra = sorted(f"{kind} {address}" for address, kind in again.items()
                       if kind not in (None, "read") and not (kind in ("create", "replace") and address in creates)
                       and not (replaced and address == CONFIG_ADDRESS and kind == "update")
                       and not (kind == "forget" and address in forgets))
        if extra:
            refuse(f"terraform: the retry's plan does more than create what the first plan created: {'; '.join(extra)}")
        retry = sorted(f"{kind} {address}" for address, kind in again.items() if kind in ("create", "replace", "update", "forget"))
        say("terraform_retry", changes=retry)
        if retry and not apply("retry_apply", retry_file):
            if "retry_apply" in applied_at:
                failed_statements(client, applied_at["retry_apply"])
            return False
    rc = plan("final_plan", None)
    if rc is None:
        return False
    if rc != 0:
        say("terraform_final_plan", ok=False, reason="the plan after the apply isn't empty")
        return False
    # On every pass, nothing to apply and a retry included, so a re-run of the same release finishes what a failed grant left.
    return catalog_access(client, catalog, users, write=True)

def bundle_root(kit: Path, bundle: str, variables: dict) -> str:
    """The kit target's root for a bundle: <kit_folder>/.bundle/<bundle name>/<environment> (bundles/*/databricks.yml)."""
    text = (kit / "bundles" / bundle / "databricks.yml").read_text(encoding="utf-8")
    name = re.search(r"^bundle:\n  name: (\S+)$", text, re.M)
    if not name or not variables.get("kit_folder") or not variables.get("environment"):
        refuse(f"{bundle}: its bundle name, kit_folder or environment can't be read, so its root can't be checked")
    return f"{variables['kit_folder'].rstrip('/')}/.bundle/{name[1]}/{variables['environment']}"


def gone(client, path: str) -> bool:
    """Whether a workspace path no longer exists (an error other than NotFound is a stop: the check can't be made)."""
    from databricks.sdk.errors import NotFound

    try:
        client.workspace.get_status(path)
    except NotFound:
        return True
    except Exception as error:  # the class only
        refuse(f"{path} can't be checked ({type(error).__name__})")
    return False


def bundle_remove(bundle: str, kit: Path, target: str, variables: dict, client, host: str, bindir: Path, home: Path, runner,
                  dry_run: bool = False) -> str:
    """remove mode, one bundle: validated, its prevent_destroy resources unbound (state only), then `bundle destroy --auto-approve`,
    which deletes every resource its state holds and the bundle root's files (bundle/phases/destroy.go:89-184 @v1.26.0); then the root
    must be gone. The CLI lists what it deletes before it does, and that list is printed: keys and names, never values. Returns the
    failed step, or ""."""
    folder = kit / "bundles" / bundle

    def cli(step: str, *args: str) -> tuple[int, list[str], str]:
        token = mint(client)
        rc, out, err = runner(["databricks", "bundle", *args, "-t", target], clean_env(bindir, home, host, token, variables), folder)
        if rc:
            say(step, ok=False, rc=rc, tail=scrub(out + err, [token])[-30:])
        return rc, scrub(out + err, [token]), out

    root = bundle_root(kit, bundle, variables)
    if gone(client, root):  # never deployed, or removed already: the CLI's own rule (destroy.go assertRootPathExists), checked here
        # because validate would make the root first (validate.FilesToSync -> sync.New -> MkdirsByPath(file_path) @v1.26.0)
        say(f"{bundle}_would_delete" if dry_run else f"{bundle}_destroy", ok=True, root=root, root_exists=False, count=0, keys=[],
            skipped="no bundle root: never deployed, or removed already")
        return ""
    if cli(f"{bundle}_validate", "validate", "--strict")[0]:
        return f"{bundle}_validate"
    say(f"{bundle}_validate", ok=True)
    if dry_run:  # what the destroy would delete: every key the state holds, which the plan shows as anything but a create
        rc, _, out = cli(f"{bundle}_plan", "plan", "-o", "json")
        if rc:
            return f"{bundle}_plan"
        plan = parsed(out, f"{bundle}'s plan").get("plan") or {}
        unbind = [f"resources.{k}" for k in UNBIND_BEFORE_DESTROY.get(bundle, [])]
        keys = sorted(k for k, v in plan.items() if (v or {}).get("action") != "create" and k not in unbind)
        say(f"{bundle}_would_delete", count=len(keys), keys=keys, unbind_then_delete_last=[k for k in unbind if k in plan], root=root,
            root_exists=not gone(client, root))
        return ""
    if UNBIND_BEFORE_DESTROY.get(bundle):  # only a key the state still holds: a re-run after a failed destroy finds it unbound
        rc, _, out = cli(f"{bundle}_plan", "plan", "-o", "json")
        if rc:
            return f"{bundle}_plan"
        plan = parsed(out, f"{bundle}'s plan").get("plan") or {}
        for key in UNBIND_BEFORE_DESTROY[bundle]:
            if (plan.get(f"resources.{key}") or {}).get("action") in (None, "create"):
                say(f"{bundle}_unbind", ok=True, key=key, skipped="not in state")
                continue
            if cli(f"{bundle}_unbind", "deployment", "unbind", key)[0]:
                return f"{bundle}_unbind"
            say(f"{bundle}_unbind", ok=True, key=key, why="prevent_destroy: deleted on its own, last")
    rc, lines, _ = cli(f"{bundle}_destroy", "destroy", "--auto-approve")
    if rc:
        return f"{bundle}_destroy"
    # Each deleted resource is "  <action> <key>" (deployplan/action.go:20-22 @v1.26.0), then "Destroy: N deleted" (destroy.go:200)
    listed = [line.strip() for line in lines if line.startswith(("  ", "\t")) and line.strip()][:200]
    summary = [line for line in lines if line.startswith("Destroy: ")][-1:]
    nothing = any("No active deployment found to destroy" in line for line in lines)  # exit 0 (destroy.go:289-291)
    removed = gone(client, root)
    if nothing:
        say(f"{bundle}_destroy", ok=removed, skipped="no active deployment", root=root, root_gone=removed,
            **({} if removed else {"reason": "nothing was destroyed, yet the bundle's root is there: its state isn't where this run looked"}))
        return "" if removed else f"{bundle}_destroy"
    if not summary:
        say(f"{bundle}_destroy", ok=False, reason="the destroy printed no summary, so what it deleted can't be told", deleted=listed)
        return f"{bundle}_destroy"
    say(f"{bundle}_destroy", ok=True, deleted=listed, summary=summary)
    say(f"{bundle}_root", ok=removed, path=root)
    return "" if removed else f"{bundle}_root"


def project_exists(client) -> bool:
    from databricks.sdk.errors import NotFound

    try:
        client.postgres.get_project(TFSTATE_PROJECT)
    except NotFound:
        return False
    except Exception as error:  # the class only: an SDK error's text can carry a response body
        refuse(f"the state project {TFSTATE_PROJECT} can't be read ({type(error).__name__})")
    return True


def remove_state_project(client) -> bool:
    """remove mode's last deletion: core's Lakebase project, which held Terraform's state, purged (a plain delete is soft,
    bundle/direct/dresources/postgres_project.go:198-203 @v1.26.0, and would keep its name), then read back as gone."""
    from databricks.sdk.errors import NotFound

    try:
        client.postgres.delete_project(TFSTATE_PROJECT, purge=True).wait()  # a DeleteProjectOperation (SDK 0.168.0)
    except NotFound:
        say("state_project", ok=True, name=TFSTATE_PROJECT, skipped="already gone")
        return True
    except Exception as error:  # the class only
        say("state_project", ok=False, name=TFSTATE_PROJECT, error=type(error).__name__)
        return False
    try:
        client.postgres.get_project(TFSTATE_PROJECT)
    except NotFound:
        say("state_project", ok=True, name=TFSTATE_PROJECT, purged=True)
        return True
    except Exception as error:  # the class only
        say("state_project", ok=False, name=TFSTATE_PROJECT, error=type(error).__name__)
        return False
    say("state_project", ok=False, name=TFSTATE_PROJECT, reason="still there after a purged delete")
    return False


def remove_record(client, kit_folder: str | None) -> bool:
    """remove mode's last step: the install record, so the bootstrap is open again."""
    if not kit_folder:
        return True
    path = f"{kit_folder.rstrip('/')}/{RECORD}"
    try:
        client.workspace.delete(path)
    except Exception as error:  # NotFound included: checked below
        if type(error).__name__ not in ("NotFound", "ResourceDoesNotExist"):
            say("install_record", ok=False, path=path, error=type(error).__name__)
            return False
    removed = gone(client, path)
    say("install_record", ok=removed, path=path, removed=removed)
    return removed


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_record(client, path: str) -> dict | None:
    """The install record, or None if there's none. Anything else that isn't a record cap-deploy wrote stops the run. An error shows its
    class only: an SDK error's text can carry a response body."""
    from databricks.sdk.errors import NotFound
    from databricks.sdk.service.workspace import ExportFormat

    try:
        content = client.workspace.export(path, format=ExportFormat.AUTO).content
    except NotFound:
        return None
    except Exception as error:  # any other answer means the rule can't be checked
        refuse(f"the install record {path} can't be read ({type(error).__name__}), so which install this is can't be checked")
    try:
        record = json.loads(base64.b64decode(content or "", validate=True).decode("utf-8"))
    except ValueError:
        refuse(f"the install record {path} doesn't decode as JSON")
    if not isinstance(record, dict) or set(record) - RECORD_OPTIONAL != RECORD_FIELDS or record["status"] not in RECORD_STATUSES:
        refuse(f"{path} isn't an install record cap-deploy wrote: it needs exactly {', '.join(sorted(RECORD_FIELDS))}, with a status of "
               f"{' or '.join(sorted(RECORD_STATUSES))}, and at most {' and '.join(sorted(RECORD_OPTIONAL))}")
    if INPUTS_DIGEST in record and not (isinstance(record[INPUTS_DIGEST], str) and build_wheel.SHA256.fullmatch(record[INPUTS_DIGEST])):
        refuse(f"{path}'s {INPUTS_DIGEST} isn't a lowercase hex SHA-256")
    if TF_APPLY in record and not (record[TF_APPLY] is None or isinstance(record[TF_APPLY], str) and record[TF_APPLY]):
        refuse(f"{path}'s {TF_APPLY} isn't a time or null")
    if TABLE_PIN in record and not (isinstance(record[TABLE_PIN], str) and TABLE_ID.fullmatch(record[TABLE_PIN])):
        refuse(f"{path}'s {TABLE_PIN} isn't a Unity Catalog table ID")
    if APPLIED_CHANGE in record and not (isinstance(record[APPLIED_CHANGE], str) and changes.CHANGE_ID.fullmatch(record[APPLIED_CHANGE])):
        refuse(f"{path}'s {APPLIED_CHANGE} isn't a change set's id")
    if APPLIED_AT in record and not (isinstance(record[APPLIED_AT], str) and record[APPLIED_AT]):
        refuse(f"{path}'s {APPLIED_AT} isn't a time")
    if ADMIN_CODE in record and not (record[ADMIN_CODE] is None or isinstance(record[ADMIN_CODE], str) and record[ADMIN_CODE]):
        refuse(f"{path}'s {ADMIN_CODE} isn't a time or null")
    history = record.get(REOPENED)
    if REOPENED in record and not (isinstance(history, list) and history and all(
            isinstance(h, dict) and set(h) == REOPEN_ENTRY and all(isinstance(v, str) for v in h.values()) for h in history)):
        refuse(f"{path}'s {REOPENED} isn't what the bootstrap notebook's reopen writes: a list of {', '.join(sorted(REOPEN_ENTRY))}, one "
               "per re-point")
    return record


def write_record(client, path: str, record: dict, overwrite: bool) -> None:
    """Writes the record (its folder first), then reads it back."""
    from databricks.sdk.errors import ResourceAlreadyExists
    from databricks.sdk.service.workspace import ImportFormat

    content = base64.b64encode((json.dumps(record, indent=2, sort_keys=True) + "\n").encode("utf-8")).decode("ascii")
    try:
        client.workspace.mkdirs(path.rsplit("/", 1)[0])
        client.workspace.import_(path, content=content, format=ImportFormat.RAW, overwrite=overwrite)
    except ResourceAlreadyExists:
        refuse(f"another run wrote the install record {path} meanwhile: run again, and the rule reads it")
    except Exception as error:  # a refused write, or one that can't be made: the class only
        refuse(f"the install record {path} can't be written ({type(error).__name__})")
    if read_record(client, path) != record:
        refuse(f"the install record {path} doesn't read back as written")


def install_record(client, kit_folder: str | None, environment: str, release: str, commit: str) -> str:
    """Bootstrap's one-shot rule, before any stage. Bootstrap mode only creates, so re-running one release is harmless (it creates what's
    missing, and on a finished install nothing), but another release would bring its new resources in without apply mode's approvals.
    So the record, written when an install starts, names its release: only that release continues it, finished or not. It guards against
    a person or a bad run bootstrapping a new release by mistake, not against cap-ci, which writes its own kit folder, or a workspace
    admin, who on purpose can re-point a started record to another release (the bootstrap notebook's reopen, which names who and when
    in it) or delete the record. Deleting it doesn't make another release installable on its own: pre-flight check 3 then counts the
    install's schemas, and create-only refuses whatever the new release changes. Returns the record's path."""
    if not kit_folder or not kit_folder.startswith("/"):
        refuse(f"config/{environment}/kit.yaml's kit_folder ({kit_folder!r}) isn't a workspace folder: the install record lives there")
    path = f"{kit_folder.rstrip('/')}/{RECORD}"
    record = read_record(client, path)
    if record is None:
        record = {"environment": environment, "release": release, "commit": commit, "status": "started", "started_at": utc_now(),
                  "finished_at": None, TF_APPLY: None}
        write_record(client, path, record, overwrite=False)
        say("install_record", path=path, status="started", written=True)
        return path
    if record["environment"] != environment:
        refuse(f"{path} records environment {record['environment']}'s install, and this run is --env {environment}: one kit folder holds "
               f"one bootstrapped environment, so give {environment} a kit_folder of its own in its kit.yaml")
    if record["release"] != release:
        refuse(f"{path}: environment {environment}'s install was {record['status']} by release {record['release']} (commit "
               f"{record['commit']}) at {record['started_at']}, and this run's release is {release}. A new release on an installed "
               "environment goes through apply mode, with its approvals, which isn't built yet. "
               + ("To continue this install with another release on purpose, a workspace admin re-points the record to it with the "
                  "bootstrap notebook's reopen mode" if record["status"] == "started" else
                  f"To install another release before then, remove this install first with its own release {record['release']} "
                  "(--mode remove --discard-history, which deletes its eval history), then bootstrap the new one"))
    say("install_record", path=path, status=record["status"], written=False,
        **({"reopened": len(record[REOPENED])} if REOPENED in record else {}))
    return path


def finish_record(client, path: str, release: str) -> bool:
    """After a run of every stage succeeded: the record says finished. Left as it is if it already does."""
    record = read_record(client, path)
    if record is None or record["release"] != release:
        say("install_record", ok=False, path=path, reason="the record changed during this run: it no longer names this run's release")
        return False
    if record["status"] == "finished":
        say("install_record", path=path, status="finished", written=False)
        return True
    write_record(client, path, {**record, "status": "finished", "finished_at": utc_now()}, overwrite=True)
    say("install_record", path=path, status="finished", written=True)
    return True


def mark_terraform_apply(client, path: str, release: str) -> bool:
    """bootstrap, just before its first terraform apply (after the create-only check): the record says an apply started, so a removal
    that later finds no state can tell a state never written (null) from one lost after an apply. Set once and never cleared; a record
    from before the field gains it. A stop between this write and the apply makes a removal stop too: the safe side."""
    record = read_record(client, path)
    if record is None or record["release"] != release:
        say("install_record", ok=False, path=path, reason="the record changed during this run: it no longer names this run's release")
        return False
    if record.get(TF_APPLY) is None:
        stamped = utc_now()
        write_record(client, path, {**record, TF_APPLY: stamped}, overwrite=True)
        say("install_record", path=path, terraform_apply_started_at=stamped, written=True)
    return True


def steps_of(logs: str) -> list[dict]:
    """cap-deploy's JSON steps in a run's logs."""
    found = []
    for line in logs.splitlines():
        if line.startswith('{"step"'):
            try:
                found.append(json.loads(line))
            except ValueError:
                continue
    return found


def run_result(run: dict) -> tuple[str | None, str | None]:
    """A Jobs API 2.2 run's lifecycle state and its result."""
    status = run.get("status") or {}
    state = status.get("state") or (run.get("state") or {}).get("life_cycle_state")
    result = (status.get("termination_details") or {}).get("code") or (run.get("state") or {}).get("result_state")
    return state, result


def approved_envelope(client, a, job_id: int, change, *, study_groups: dict[str, str] | None = None,
                      warehouse_scope: dict | None = None) -> dict:
    """apply mode's plan run, checked before its envelope is read (the owner): a run of this Job, TERMINATED SUCCESS, with job_parameters
    mode=plan and change=<id>, which started on this release. Then its envelope: well formed (envelope.verify), of every stage, create-only
    on the approvals table, and of this release, base and tree. The hash binds the pairs, so the run supplies the pairs the approval
    signed and nothing else; apply's own fresh plans stay the guard (envelope.outside, before each stage writes)."""
    from databricks.sdk.errors import DatabricksError

    name, run_id = f"cap-deploy-{a.env}", int(a.plan_run)
    try:
        run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": run_id}) or {}
    except DatabricksError as error:
        refuse(f"plan run {run_id} can't be read as cap-ci ({type(error).__name__})")
    if run.get("job_id") != job_id:
        refuse(f"plan run {run_id} isn't a run of {name} (job {job_id}): only that Job's plan runs are approved")
    state, result = run_result(run)
    if (state, result) != ("TERMINATED", "SUCCESS"):
        refuse(f"plan run {run_id} is {state} {result or ''}".rstrip() + ", not TERMINATED SUCCESS")
    params = {q.get("name"): q.get("value", q.get("default")) for q in run.get("job_parameters") or []}
    if params.get("mode") != "plan" or params.get("change") != a.change_id:
        refuse(f"plan run {run_id} ran mode {params.get('mode')!r} for change {params.get('change')!r}, not plan for {a.change_id}")
    tasks = run.get("tasks") or []
    if len(tasks) != 1 or not tasks[0].get("run_id"):
        refuse(f"plan run {run_id} has {len(tasks)} tasks, not cap-deploy's one")
    try:
        output = client.api_client.do("GET", "/api/2.2/jobs/runs/get-output", query={"run_id": tasks[0]["run_id"]}) or {}
    except DatabricksError as error:
        refuse(f"plan run {run_id}'s output can't be read as cap-ci ({type(error).__name__})")
    if output.get("logs_truncated"):
        refuse(f"plan run {run_id}'s log is cut short, so its envelope can't be read whole")
    found = steps_of(output.get("logs") or "")
    starts = [s for s in found if s.get("step") == "start"]
    printed = [s for s in found if s.get("step") == "envelope"]
    if len(starts) != 1 or starts[0].get("release") != a.release or starts[0].get("mode") != "plan":
        refuse(f"plan run {run_id} didn't plan on this release ({a.release[:12]}): a change is applied by the release it was planned with")
    if len(printed) != 1:
        refuse(f"plan run {run_id} printed {len(printed)} envelopes, not one")
    step = {k: v for k, v in printed[0].items() if k not in ("step", "t")}
    problems = envelope.verify(step)
    if not problems:
        if not envelope.complete(step):
            problems.append(f"the envelope is of {', '.join(step['stages'])}, not every stage")
        problems += envelope.create_only_problems(step)
        if (step["release"], tuple(step["base"]), tuple(step["tree"])) != (a.release, tuple(change.base), tuple(change.tree)):
            problems.append("the envelope's release, base or tree isn't this apply's")
    if problems:
        refuse(f"plan run {run_id}'s envelope can't be applied: " + "; ".join(problems))
    # DAB permission changes identify groups by name. Bind the exact SCIM identities and ACL
    # to the approval hash as well as the trusted plan output.
    bindings = [{k: v for k, v in s.items() if k not in ("step", "t")}
                for s in found if s.get("step") == "study_warehouse_permissions"]
    expected = [{"warehouse": "cap-evals", "level": "CAN_USE", "groups": study_groups}] if study_groups else []
    if bindings != expected:
        refuse(f"plan run {run_id}'s study warehouse group record is missing, duplicated or changed. Re-plan and approve again")
    scopes = [s.get("scope") for s in found if s.get("step") == "study_warehouse_scope"]
    if scopes != ([warehouse_scope] if warehouse_scope else []):
        refuse(f"plan run {run_id}'s verified direct warehouse permissions changed. Re-plan and approve again")
    if step.get("reader_scope_sha256") != envelope.reader_scope(study_groups, warehouse_scope):
        refuse(f"plan run {run_id}'s signed reader permissions changed. Re-plan and approve again")
    say("approved_plan", run=run_id, sha256=step["sha256"], changes={s: len(v) for s, v in step["stages"].items()})
    return step


def approvers_of(client, group_id: str | None) -> tuple[list[str] | None, str | None]:
    """The approvers group's members that apply would count today, by userName: direct members of type Users who are SCIM users and not
    deactivated (approvals.row_problems' person rule), read as cap-ci. The command center's pre-check of the person who clicks Approve
    (the M7 design's decision 3); apply reads the group again. Their userNames are all a plan run prints of them. Returns (names, None),
    or (None, why) when the group can't be read, which never fails the plan."""
    if group_id is None:
        return None, "this run names no --approvers-group"
    try:
        members = approvals.read_members(client, group_id)
        names = []
        for member in members:
            user_id = str(member.get("value") or "")
            if not approvals.is_direct_user(members, user_id):
                continue
            user = approvals.read_user(client, user_id)
            if user and user.get("active") is not False and isinstance(user.get("userName"), str):
                names.append(user["userName"])
    except Exception as error:  # the class only: an SDK error's text can carry a response body
        return None, f"the approvers group {group_id} can't be read as cap-ci ({type(error).__name__})"
    return sorted(set(names)), None


def plan_card(client, a, change, fields: dict, remote_drift: list[str] | None = None) -> dict:
    """The `card` step (M7): what the command center shows and binds its Approve button to, from this release's own rules. The printed
    envelope is read back as approve and apply read it (verify, complete, create-only on the approvals table), so `approvable` is their
    answer; then each stage's counts, deletes and replaces, and access changes (envelope.card); the approvers (approvers_of); and the
    hours an approval of this run has (approvals.APPROVAL_HOURS, from the run's end). The app still checks that the run is this Job's
    plan of this change; apply checks everything again."""
    printed = json.loads(json.dumps(fields))
    problems = envelope.verify(printed)
    if not problems:
        if not envelope.complete(printed):
            problems.append(f"the envelope is of {', '.join(printed['stages'])}, not every stage")
        problems += envelope.create_only_problems(printed)
    names, why = approvers_of(client, a.approvers_group)
    return {"sha256": fields["sha256"], "change": change.id, "upgrade": change.tree[0] != change.base[0], "approvable": not problems,
            "problems": problems, "stages": envelope.card(printed), "approvers": names, "approvers_problem": why,
            "approve_hours": approvals.APPROVAL_HOURS, **({"remote_drift": remote_drift} if remote_drift else {})}


def approval_of(client, warehouse: str | None, catalog: str, record: dict, a, change, step: dict) -> dict:
    """The approval of this plan (approvals.check, as cap-ci): its row binds the change, the base, the tree and the envelope's hash, its
    author is a person who's a direct member of the approvers group, and it's no older than 24 h."""
    if not warehouse:
        refuse(f"config/{a.env}/kit.yaml names no warehouse_id, on which the approvals are read")
    schema = f"{catalog}.{approvals.TABLE.split('.')[0]}"
    try:
        writers = approvals.external_writers(client, catalog)
    except Exception as error:  # the class only, as below
        refuse(f"{schema}'s privileges can't be read as cap-ci ({type(error).__name__}), so whether an external engine could write the "
               "approvals table can't be checked")
    if writers:
        refuse(f"{', '.join(writers)} {'holds' if len(writers) == 1 else 'hold'} {approvals.EXTERNAL_USE} on {schema}: an external "
               "engine's credentials can write the approvals table's storage directly, and an approval's author is read from its Delta "
               f"history, which such a write could forge. Revoke {approvals.EXTERNAL_USE} there (on the schema, or on the catalog it's "
               "inherited from), then run the apply again")
    say("external_use", ok=True, schema=schema)
    expected = {"change_id": a.change_id, "env": a.env, "base_release": change.base[0], "base_inputs": change.base[1],
                "tree_release": change.tree[0], "tree_inputs": change.tree[1], "envelope_sha256": step["sha256"]}
    try:
        found, problems = approvals.check(client, warehouse, catalog, record[TABLE_PIN], a.approvers_group, expected)
    except Exception as error:  # a refused or failed read: the class only (a statement's or SDK error's text can carry a body)
        refuse(f"the approvals can't be read as cap-ci ({type(error).__name__})")
    if found is None:
        refuse("no approval of this plan counts: " + "; ".join(problems[:5]) + (f" (and {len(problems) - 5} more)" if len(problems) > 5 else ""))
    say("approval", ok=True, **found)
    return found


def pin_table(client, path: str, release: str, catalog: str, warehouse: str | None = None, check: bool = False) -> bool:
    """The approvals table's Unity Catalog ID pinned in the install record (TABLE_PIN), which apply mode then holds every read to.
    bootstrap pins it after its Terraform stage; approvals-table mode (check) first reads the table and its history, which approvals.py
    must accept as they are. A record pinning another table is a stop: the notebook's repin moves a pin, never a run."""
    from databricks.sdk.errors import DatabricksError

    try:
        table_id = approvals.read_table_id(client, catalog)
        problems = []
        if check:
            seen_id, properties, history = approvals.read_table(client, warehouse, catalog)
            problems = approvals.table_problems(seen_id, properties, table_id or "") + approvals.history_problems(history, table_id or "")
    except DatabricksError as error:
        refuse(f"the approvals table can't be read as cap-ci ({type(error).__name__})")
    if not isinstance(table_id, str) or not TABLE_ID.fullmatch(table_id):
        refuse(f"{catalog}.{approvals.TABLE} has no Unity Catalog table ID to pin")
    if problems:
        refuse(f"{catalog}.{approvals.TABLE} isn't a table approvals can be checked against: " + "; ".join(problems))
    record = read_record(client, path)
    if record is None or record["release"] != release:
        say("install_record", ok=False, path=path, reason="the record changed during this run: it no longer names the release it did")
        return False
    if record.get(TABLE_PIN) == table_id:
        say("table_pin", ok=True, table_id=table_id, written=False)
        return True
    if TABLE_PIN in record:
        refuse(f"{path} pins approvals table {record[TABLE_PIN]}, and {catalog}.{approvals.TABLE} is {table_id}: a recreated table is "
               "re-pinned by a person, with the bootstrap notebook's repin, never by a run")
    write_record(client, path, {**record, TABLE_PIN: table_id}, overwrite=True)
    say("table_pin", ok=True, table_id=table_id, written=True)
    return True


def _unpublished_inputs(folder: Path, tree: dict) -> set[str]:
    """Before publication, only a byte-identical subset of this tree can be resumed."""
    present = _input_files(folder, tree)
    if build_wheel.INPUTS_FILE in present:
        refuse(f"the applied inputs {folder} were published concurrently: verify the existing snapshot on retry")
    root = folder.resolve()
    for path in sorted(present):
        item = folder / path
        if not item.resolve(strict=True).is_relative_to(root) or item.is_symlink():
            refuse(f"{folder}: {path} isn't a regular file inside the snapshot")
        data = tree[path][1]
        if item.stat().st_size != len(data) or item.read_bytes() != data:
            refuse(f"{folder}: {path} differs from the approved inputs. No existing file will be replaced.")
    return present


def _wait_for_inputs(folder: Path, tree: dict) -> None:
    """Allow bounded mount visibility lag after upload. Never retry a conflict, bad data or an unreadable file."""
    expected = set(tree)
    for delay in (0, 1, 2, 4, 8):
        if delay:
            time.sleep(delay)
        try:
            if folder.is_dir() and _unpublished_inputs(folder, tree) == expected:
                return
        except FileNotFoundError:
            continue
    refuse(f"the applied inputs {folder} are incomplete. Retry apply in the recovery notebook with this change "
           "and plan_run while its approval is current.")


def write_inputs(catalog: str, env: str, tree: dict, run: str, *, client) -> str:
    """Create immutable files directly at their digest. Volumes can refuse a large directory rename with E2BIG.

    The INPUTS manifest is published only after all files read back correctly. A missing manifest never qualifies
    as installed. The install record moves only after inputs_folder verifies the complete snapshot as a reader.
    """
    from concurrent.futures import ThreadPoolExecutor
    from databricks.sdk.errors import NotFound

    digest = changes.digest(tree)
    final = VOLUMES / catalog / OPS_SCHEMA / INPUTS_VOLUME / env / digest
    listing = build_wheel.INPUTS_FILE

    def require_unpublished() -> None:
        # A cached negative result from the mount cannot authorize adding objects to a sealed snapshot.
        try:
            client.files.get_metadata(str(final / listing))
        except NotFound:
            return
        except Exception as error:
            why = f"could not establish whether the manifest exists ({type(error).__name__})"
        else:
            why = "the manifest already exists"
        refuse(f"the applied inputs {final}: {why}. Verify the existing snapshot on retry.")

    def publish(path: str, data: bytes) -> str | None:
        try:
            # The Files API creates parent directories and refuses overwrites, including after a concurrent write.
            client.files.upload(str(final / path), io.BytesIO(data), overwrite=False)
        except Exception as error:
            # A lost response may have committed the object. Return only the exception class so the calling
            # thread can refuse the batch without exposing an SDK response body in a traceback.
            return (f"the applied inputs {final}: could not create {path} ({type(error).__name__}). "
                    "Retry apply in the recovery notebook with this change and plan_run while its approval is current.")
        return None

    try:
        if final.is_symlink():
            refuse(f"the applied inputs {final} is a link")
        if (final / listing).exists() or (final / listing).is_symlink():
            if inputs_folder(final, digest, env) != tree:
                refuse(f"{final} exists and doesn't hold this change's inputs")
            say("inputs", ok=True, digest=digest, written=False, reused=True)
            return digest
        # Check paths again here because this writer no longer has an isolated staging folder.
        for path, (mode, _) in tree.items():
            kind = changes.root_of(path, env)
            if not kind or mode not in ("100644", "100755") or (mode == "100755" and kind != "tasks"):
                refuse("the approved inputs contain an invalid path or file mode")
        if not all(f"config/{env}/{name}" in tree for name in INPUTS):
            refuse("the approved inputs lack required configuration files")
        present = _unpublished_inputs(final, tree) if final.exists() else set()
        missing = sorted(set(tree) - present)
        workers = 5
        with ThreadPoolExecutor(max_workers=workers) as pool:
            # Bound outstanding work even when an upload fails midway.
            for i in range(0, len(missing), workers):
                require_unpublished()
                batch = missing[i:i + workers]
                results = list(pool.map(publish, batch, (tree[path][1] for path in batch)))
                if problem := next((message for message in results if message), None):
                    refuse(problem)
        _wait_for_inputs(final, tree)
        require_unpublished()
        if problem := publish(listing, changes.manifest(tree)):
            refuse(problem)
        for delay in (1, 2, 4, 8):
            if (final / listing).is_file():
                break
            time.sleep(delay)
    except OSError as error:
        refuse(f"the applied inputs {final} could not be checked ({type(error).__name__})")
    if inputs_folder(final, digest, env) != tree:
        refuse(f"{final} doesn't read back as written")
    say("inputs", ok=True, digest=digest, written=True, files=len(tree), resumed=len(present), run=run)
    return digest


def applied_record(client, path: str, before: dict, release: str, commit: str, digest: str, change_id: str, owed: bool = False) -> bool:
    """apply mode's last write: the record moves to the tree's release and inputs, naming the change and when, and, `owed`, with the
    command center's code still to deploy (ADMIN_CODE null). It's read again first, and must still be what this run started from
    (finished, this environment, the same release and inputs)."""
    now = read_record(client, path)
    keys = ("environment", "status", "release", INPUTS_DIGEST)
    if now is None or any(now.get(k) != before.get(k) for k in keys):
        say("install_record", ok=False, path=path, reason="the record changed during this run: it isn't the one this apply started from")
        return False
    write_record(client, path, {**now, "release": release, "commit": commit, INPUTS_DIGEST: digest, APPLIED_CHANGE: change_id,
                                APPLIED_AT: utc_now(), **({ADMIN_CODE: None} if owed else {})}, overwrite=True)
    say("install_record", path=path, release=release, inputs_digest=digest, applied_change=change_id, written=True)
    return True


def parse(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="cap-deploy", description=__doc__.split("\n\n")[0])
    p.add_argument("--release-zip", required=True, help="The release zip (cap_ops.releases), written by build_wheel.py --write-release")
    p.add_argument("--release", required=True, help="Its published MANIFEST SHA-256, the release's anchor")
    p.add_argument("--env", required=True, help="The environment: config/<env>/kit.yaml")
    p.add_argument("--mode", default="plan", help="plan, or bootstrap (the stages from core up to any one, in order): deploy what the "
                                                  "plan creates, then re-plan to 0")
    p.add_argument("--stages", default=",".join(STAGES), help="Stages to run, comma-separated; they always run in deploy order")
    # true or false, or bare for true: the Job passes {{job.parameters.dry_run}} and the like, and an unresolved reference fails here
    p.add_argument("--dry-run", nargs="?", const="true", default="false", choices=["true", "false"],
                   help="remove mode: list what each stage would delete, and delete nothing")
    p.add_argument("--discard-history", nargs="?", const="true", default="false", choices=["true", "false"],
                   help="remove mode: core's destroy deletes its schemas with every table in them (the eval results, the traces' views): "
                        "say so")
    p.add_argument("--job-run", help="This run's ID in cap-deploy-<env> ({{job.run_id}}): bootstrap and remove run only as a run of it")
    p.add_argument("--config", help="The environment's inputs (kit.yaml, coding-agent-config.json, kill-switch.json, client.json), put at "
                                    "config/<env>/: the folder the bootstrap wrote. Leave it out for an environment the release carries (dev)")
    p.add_argument("--change", help="plan mode: a change set's folder (change.json and files/, PR-10's format): plan the environment's "
                                    "inputs after it, and print its diff")
    # PR-2b-3a: the Job's parameters (empty when not given: the Job's defaults) and its bound approvers group.
    p.add_argument("--change-id", default="", help="plan and apply modes: a drafted change set's id, read from "
                                                   "/Volumes/<catalog>/cap_ops/changes/<id>")
    p.add_argument("--plan-run", default="", help="apply mode: the run of this Job whose envelope the approval signed")
    p.add_argument("--approvers-group", default="", help="the approvers account group's SCIM ID, a literal in the Job's spec")
    a = p.parse_args(argv)
    a.dry_run, a.discard_history = a.dry_run == "true", a.discard_history == "true"
    a.change_id, a.plan_run, a.approvers_group = a.change_id or None, a.plan_run or None, a.approvers_group or None
    return a


def command_center_group_check(client, group: str | None, where: str = "the installed kit.yaml",
                               fix: str = "draft a change set whose kit.yaml names an existing one") -> None:
    """kit.yaml's command_center_group, when it names one (the bundles' default, admins, needs no check): a workspace group the workspace
    can see, the way the notebook finds admins (workspace SCIM by displayName), exactly one. core and admin name it in CAN_USE entries,
    and a deploy naming a group the workspace can't see fails partway, so a plan with one never reaches an approver. An account group
    shows here only once it's assigned to the workspace. Read as cap-ci, a workspace admin. `where` names the kit.yaml the value came
    from, and `fix` the way out besides recreating the group: a change set on an install, install run again before one."""
    if group is None or group == "admins":
        return
    if not group.strip() or '"' in group or "\\" in group:
        refuse(f"command_center_group {group!r} isn't a group name a filter can hold: name the workspace group plainly")
    try:
        found = (client.api_client.do("GET", "/api/2.0/preview/scim/v2/Groups",
                                      query={"filter": f'displayName eq "{group}"', "attributes": "id,displayName"}) or {}).get("Resources") or []
    except Exception as error:  # the class only, whatever it is (approval_of's rule): an error's text can carry a response body
        refuse(f"the workspace's groups can't be read as cap-ci ({type(error).__name__}), so command_center_group {group!r} can't be checked")
    found = [g for g in found if g.get("displayName") == group]
    if len(found) != 1:
        refuse(f"command_center_group {group!r} (from {where}): " + ("no workspace group has that name" if not found else
               f"{len(found)} groups have that name") + ". core and admin give it CAN_USE on cap-evals and the command center, so it must be "
               f"one group the workspace can see (an account group must be assigned to the workspace first). Recreate or assign that group, "
               f"or {fix}")
    say("command_center_group", ok=True, group=group)


def command_center_groups_check(client, values: dict, *where_fix: str) -> None:
    """core's and admin's command_center_group: bundle-vars gives both the one shared value, and both are read anyway."""
    for group in dict.fromkeys(values["vars"].get(b, {}).get("command_center_group") for b in ("core", "admin")):
        command_center_group_check(client, group, *where_fix)


def job_spec_values(settings: dict) -> dict[str, str]:
    """The literal --release-zip, --release, --env and --config in a cap-deploy Job's task parameters (the spec install wrote)."""
    params = ((((settings.get("tasks") or [{}])[0]).get("python_wheel_task") or {}).get("parameters")) or []
    return {flag: params[i + 1] for i, flag in enumerate(params[:-1]) if flag in JOB_BOUND}


def active_runs(client, job_id: int) -> list[dict]:
    return (client.api_client.do("GET", "/api/2.2/jobs/runs/list", query={"job_id": job_id, "active_only": "true"}) or {}).get("runs") or []


def run_mode(client, r: dict) -> str | None:
    """An active run's mode: its listed parameters, or runs/get's (each one's value, else its default)."""
    got = r if r.get("job_parameters") is not None else (client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": r.get("run_id")}) or {})
    return {q.get("name"): q.get("value", q.get("default")) for q in got.get("job_parameters") or []}.get("mode")


def queued_after(client, job_id: int, me: str) -> None:
    """remove mode's last step: a run of the Job queued while it removed will bootstrap afresh, on an empty workspace. Name it. A queued
    drift check (the Job's default mode, which its schedule runs) isn't named: it finds no finished install and stops, writing nothing."""
    try:
        later = [r.get("run_id") for r in active_runs(client, job_id) if str(r.get("run_id")) != me and run_mode(client, r) != "drift-check"]
    except Exception as error:  # the removal is done: report, by class only, and don't fail it
        say("queued_after", ok=False, reason=f"the Job's runs can't be read ({type(error).__name__}): check for a queued run yourself")
        return
    if later:
        say("queued_after", runs=later, reason="queued while this removal ran: each will bootstrap afresh on the emptied workspace")


def job_run_check(client, a) -> int:
    """The write modes (bootstrap, remove (a dry run too), apply, approvals-table) run only as a RUNNING run of this environment's one
    cap-deploy-<env> Job (#190's, tagged
    cap_kit: bootstrap), whose max_concurrent_runs of 1 keeps two from overlapping: a one-time submit is invisible to the Job's runs.
    The run's parameters must be this process's, and its Job's spec must name this release, zip, environment and config, so a submit
    that copies a running run's ID with another release or mode is refused. That guards against mistakes, not spoofing: one given the
    same values would pass, and only admins can run as cap-ci (#198's re-check; PR-2a-7). Plan mode only reads, so it's free.
    bootstrap, remove and approvals-table (OWNER_ONLY_MODES, M7) also refuse unless the Job's direct ACL is exactly one person's
    IS_OWNER, so a run the command center's CAN_MANAGE_RUN started is refused; and refuse a run with a REPAIR in its history, since a
    repair takes new parameters while runs/get keeps the old ones (spike c). runs/get names no caller (creator_user_name is the Job's
    run-as), so the ACL is the check. Returns the Job's ID."""
    from databricks.sdk.errors import DatabricksError

    name = f"cap-deploy-{a.env}"
    if not a.job_run:
        refuse(f"--mode {a.mode} runs only as a run of the Job {name}, which runs one at a time: start it from the bootstrap notebook "
               "(install), not as a one-time submit")
    if not re.fullmatch(r"[0-9]+", a.job_run):
        refuse(f"--job-run {a.job_run!r} isn't a run ID: the Job's {{{{job.run_id}}}} didn't resolve")
    try:
        found, token = [], None
        while True:
            page = client.api_client.do("GET", "/api/2.2/jobs/list", query={"name": name, **({"page_token": token} if token else {})}) or {}
            found += [j for j in page.get("jobs") or [] if ((j.get("settings") or {}).get("tags") or {}).get("cap_kit") == "bootstrap"]
            token = page.get("next_page_token")
            if not (page.get("has_more") and token):
                break
        if len(found) != 1:
            refuse(f"{len(found)} Jobs named {name} are tagged cap_kit: bootstrap: there must be exactly the one the notebook's install made")
        job_id = found[0]["job_id"]
        job = client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": job_id}) or {}
        run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": int(a.job_run), "include_history": "true"}) or {}
        others = [r for r in active_runs(client, job_id) if str(r.get("run_id")) != a.job_run and run_mode(client, r) != "drift-check"] \
            if a.mode == "remove" else []  # a drift check only plans: it ends first, or finds no install and stops
        acl = ((client.api_client.do("GET", f"/api/2.0/permissions/jobs/{job_id}") or {}).get("access_control_list") or []
               if a.mode in OWNER_ONLY_MODES else None)
    except DatabricksError as error:  # the class only; cap-ci reads the Job as a member of admins, which the bootstrap adds
        refuse(f"the Job {name} or run {a.job_run} can't be read as cap-ci ({type(error).__name__}): cap-ci reads it as a member of "
               "admins, which the bootstrap adds")
    if run.get("job_id") != job_id:
        refuse(f"run {a.job_run} isn't a run of {name} (job {job_id})")
    concurrent = (job.get("settings") or {}).get("max_concurrent_runs")
    if concurrent != 1:  # what keeps two write runs apart: a hand edit between installs must not quietly undo it
        allows = f"allows {concurrent} runs at once" if concurrent is not None else "doesn't say how many runs it allows at once"
        refuse(f"{name} {allows}, and a write mode is safe only one at a time: set max_concurrent_runs back to 1, or run the "
               "notebook's install, which resets the Job's spec")
    state = (run.get("status") or {}).get("state") or (run.get("state") or {}).get("life_cycle_state")
    if state != "RUNNING":
        refuse(f"run {a.job_run} of {name} is {state}, not RUNNING: it isn't this run")
    params = {q.get("name"): q.get("value", q.get("default")) for q in run.get("job_parameters") or []}
    mine = {"mode": a.mode, "dry_run": str(a.dry_run).lower(), "discard_history": str(a.discard_history).lower()}
    for name_, value in (("change", a.change_id), ("plan_run", a.plan_run)):  # PR-2b-3a's parameters, on a Job whose spec has them
        if name_ in params or value is not None:
            mine[name_] = value or ""
    if params != mine:
        refuse(f"run {a.job_run}'s parameters are {json.dumps(params, sort_keys=True)}, and this process's are {json.dumps(mine, sort_keys=True)}")
    spec = job_spec_values(job.get("settings") or {})
    argv = {k: v for k, v in {"--release-zip": a.release_zip, "--release": a.release, "--env": a.env, "--config": a.config,
                              "--approvers-group": a.approvers_group}.items() if v is not None}
    if spec != argv:
        refuse(f"{name}'s spec names {json.dumps(spec, sort_keys=True)}, and this process was given {json.dumps(argv, sort_keys=True)}")
    if others:
        refuse(f"--mode remove won't run with other runs of {name} going or queued: " + ", ".join(
            f"run {r.get('run_id')} ({(r.get('status') or {}).get('state') or (r.get('state') or {}).get('life_cycle_state')})"
            for r in others) + ". Wait for them to end, or cancel them, then run the removal again")
    if a.mode in OWNER_ONLY_MODES:
        if any(h.get("type") == "REPAIR" for h in run.get("repair_history") or []):
            refuse(f"run {a.job_run} of {name} is a repair: --mode {a.mode} never runs as one, since a repair runs with new parameters "
                   "while the run still shows its old ones. Start a new run from the notebook")
        direct = sorted((str(e.get("user_name") or e.get("group_name") or e.get("service_principal_name")), p.get("permission_level"),
                         bool(e.get("user_name"))) for e in acl for p in e.get("all_permissions") or [] if not p.get("inherited"))
        if len(direct) != 1 or not direct[0][2] or direct[0][1] != "IS_OWNER":
            refuse(f"{name}'s own permissions are {', '.join(f'{who}: {level}' for who, level, _ in direct) or 'none'}, and --mode "
                   f"{a.mode} runs only while one person owns the Job and nobody else may start its runs, the command center included. "
                   "Run it from the notebook, which takes the command center's run rights away first")
    a.run_trigger = run.get("trigger")  # the rows' event: it comes only from the run itself (PERIODIC for the schedule), never a parameter
    say("job_run", ok=True, job=job_id, run=int(a.job_run), state=state, trigger=a.run_trigger, **params)
    return job_id


def approvals_table(a, kit: Path, ci: str, client, host: str, bindir: Path, home: Path, work: Path, runner, values: dict,
                    catalog: str, record_at: str, record: dict, commit: str) -> int:
    """approvals-table mode (PR-2b-3a; the owner's answer for installs from before 2b-1b): the approvals table and its two grants alone,
    from this release's Terraform, then its pin. `-target` is the one exception, and only here: such an install's release has no
    approvals table, only an apply can create one, and the other way would be the reinstall the owner ruled out. The record's release
    stays the installed one; the next change, approved, moves it."""
    if TABLE_PIN in record:
        say("done", ok=True, already_pinned=record[TABLE_PIN])
        return 0
    workspace_id = values.get("workspace_id") or ""
    if not re.fullmatch(r"[0-9]+", workspace_id):
        refuse(f"config/{a.env}/kit.yaml names no workspace_id, which the approvers group's name carries")
    group = f"cap-approvers-{workspace_id}-{a.env}"  # Terraform's local.approvers_group, and the notebook's APPROVERS
    if not terraform_stage(kit, a.env, ci, client, host, bindir, home, work, runner, "approvals-table", release=a.release,
                           catalog=catalog, approvers=group):
        say("done", ok=False, failed="terraform")
        return 1
    if not pin_table(client, record_at, record["release"], catalog, values.get("warehouse"), check=True):
        say("done", ok=False, failed="table_pin")
        return 1
    say("done", ok=True, commit=commit, release=record["release"], approvers=group)
    return 0


# The command center's Latest deploys card (II-7): one cap_obs.ci_runs row per stage a bootstrap or apply run started, written the way
# .github/actions/record-ci-run writes CI's (one Statement API INSERT with named parameters), as event workflow_dispatch so
# latest_deploys.obo.sql shows the last of each. drift-check's rows are workflow cap-deploy-plan, which that query leaves out (they only
# plan). The event is the run's trigger: schedule for the Job's schedule (PERIODIC), workflow_dispatch for any run a person or the command
# center started. A plan, a dry run, a removal and approvals-table write none. An apply's rows also name the change it applied (change_id,
# Terraform's last column), which the command center joins with change_approvals_v1; CI's, a bootstrap's and a drift check's leave it null.
CI_RUN_MODES = ("bootstrap", "apply", "drift-check")
CI_RUNS_COLUMNS = "recorded_at, workflow, job, run_id, run_attempt, event, ref, commit_sha, conclusion, plan_add, plan_change, plan_delete, url"
CI_RUNS_ROW = ("SELECT current_timestamp(), :wf, :job{n}, :run, 1, :ev, :ref, :sha, :con{n}, "
               "CAST(NULLIF(:add{n}, '') AS INT), CAST(NULLIF(:change{n}, '') AS INT), CAST(NULLIF(:del{n}, '') AS INT), :url")


def record_ci_runs(client, mode: str, catalog: str | None, warehouse: str | None, release: str, commit: str, host: str, job_id: int | None,
                   job_run: str | None, ran: list[dict], trigger: str | None = None, change_id: str | None = None) -> None:
    """The run's rows in cap_obs.ci_runs, in one statement, so the stages appear together or not at all. Never a stop: the run's own result
    stands, and a write that doesn't land is a step saying so. It says `ok: true` with `written: false`, never `ok: false`, because the
    notebook shows an `ok: false` step as FIX and ends an install's summary NEEDS YOU, and a feed row is nothing an admin can fix.
    A row holds the stage, its conclusion and its plan's counts, the Job run's id and URL, and the release and its commit: no error text,
    token, host secret or run parameter. A bootstrap writes only once its Terraform stage has ended well, since that stage makes the table.
    An apply's rows name its change_id. An upgrade whose Terraform stage failed before adding that column gets a statement that fails
    (FAILED, so nothing was written): it's sent once more without the column, so the run that most needs its rows still has them."""
    if mode == "bootstrap" and not any(s["stage"] == "terraform" and s["conclusion"] == "success" for s in ran):
        say("ci_run", ok=True, written=False, reason="cap_obs.ci_runs is Terraform's table and its stage hasn't ended well: no rows")
        return
    try:
        if not catalog or not approvals.CATALOG.fullmatch(catalog) or not warehouse:
            say("ci_run", ok=True, written=False, warning="the catalog or kit.yaml's warehouse_id isn't a usable value: no rows")
            return
        table = f"`{catalog}`.cap_obs.ci_runs"
        params = {"tbl": table, "wf": "cap-deploy-plan" if mode == "drift-check" else "cap-deploy",
                  "ev": "schedule" if trigger == "PERIODIC" else "workflow_dispatch", "run": str(job_run or ""), "ref": f"release {release[:12]}", "sha": commit,
                  "url": f"{host.rstrip('/')}/jobs/{job_id}/runs/{job_run}" if job_id and job_run else ""}
        for n, stage in enumerate(ran):
            params.update({f"job{n}": stage["stage"], f"con{n}": stage["conclusion"]})
            params.update({f"{key}{n}": "" if stage.get(name) is None else str(stage[name])
                           for key, name in (("add", "add"), ("change", "change"), ("del", "delete"))})
        def insert(linked: bool) -> None:
            approvals.sql(client, warehouse, f"INSERT INTO IDENTIFIER(:tbl) ({CI_RUNS_COLUMNS}{', change_id' if linked else ''}) "
                          + " UNION ALL ".join(CI_RUNS_ROW.format(n=n) + (", :cid" if linked else "") for n in range(len(ran))),
                          {**params, "cid": change_id} if linked else params)

        dropped = False
        try:
            insert(change_id is not None)
        except RuntimeError as error:
            if change_id is None or not str(error).endswith(" ended FAILED"):  # a timeout or a cancel may still land: never twice
                raise
            insert(False)
            dropped = True
    except Exception as error:  # a statement's state (approvals.sql says no more), or an SDK error's class: its text can carry a body
        why = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        say("ci_run", ok=True, written=False, warning=f"the ci_runs rows weren't written ({why}): the run's result stands")
        return
    say("ci_run", ok=True, written=True, rows=len(ran), stages=[s["stage"] for s in ran],
        **({"change_id_dropped": True, "reason": "the first statement, with change_id, failed: written without it"} if dropped else {}))


def main(argv: list[str] | None = None, *, client=None, runner=run, downloader=download, tools: dict | None = None,
         work_root: Path | None = None, built_for: str | None = None) -> int:
    a = parse(argv)
    if a.mode not in MODES:
        refuse(f"--mode {a.mode}: it's one of {', '.join(MODES)}")
    if not ENVIRONMENT.fullmatch(a.env):
        refuse(f"--env {a.env!r} isn't an environment name (a lowercase letter, then letters, digits and hyphens)")
    stages = a.stages.split(",")
    if not stages or any(s not in STAGES for s in stages):
        refuse(f"--stages {a.stages!r}: each must be one of {', '.join(STAGES)}")
    if a.mode == "remove" and [s for s in STAGES if s in stages] != STAGES:
        refuse(f"--mode remove removes every stage, in reverse ({', '.join(REMOVE_ORDER)}); asked: {a.stages}")
    if a.mode == "remove" and not a.discard_history:
        refuse("--mode remove deletes core's schemas with every table in them (the eval results, append-only, the integrity and "
               "quality rows, the command center's tables, the traces' views) and its experiments with their runs. Pass "
               "--discard-history to say you mean it")
    if a.mode != "remove" and (a.discard_history or a.dry_run):
        refuse("--discard-history and --dry-run belong to --mode remove")
    # PR-2b-3a's Job parameters, each checked before any path is built from it (the owner's rule).
    if a.change_id is not None and not changes.CHANGE_ID.fullmatch(a.change_id):
        refuse(f"--change-id {a.change_id!r} isn't a change set's id (change.json's own rule: letters, digits, '.', '_' or '-', at most 64)")
    if a.plan_run is not None and not re.fullmatch(r"[0-9]{1,30}", a.plan_run):
        refuse(f"--plan-run {a.plan_run!r} isn't a run ID")
    if a.approvers_group is not None and not re.fullmatch(r"[0-9]{1,30}", a.approvers_group):
        refuse(f"--approvers-group {a.approvers_group!r} isn't a SCIM ID")
    if a.change is not None and a.change_id is not None:
        refuse("--change or --change-id, not both")
    if (a.change is not None or a.change_id is not None) and a.mode not in ("plan", "apply"):
        refuse(f"a change belongs to --mode plan or apply: --mode {a.mode} deploys the inputs as they are")
    if (a.change is not None or a.change_id is not None) and a.config is None:
        refuse("a change needs --config, the environment's applied inputs the bootstrap wrote: a change set moves them")
    if a.plan_run is not None and a.mode != "apply":
        refuse("--plan-run belongs to --mode apply")
    if a.mode == "apply":
        missing = [f for f, v in (("--change-id", a.change_id), ("--plan-run", a.plan_run), ("--approvers-group", a.approvers_group),
                                  ("--config", a.config)) if v is None]
        if missing or a.change is not None:
            refuse("--mode apply applies an approved change set: it needs " + (", ".join(missing) if missing else "--change-id, not --change")
                   + " (the notebook's apply sets them)")
        if [s for s in STAGES if s in stages] != STAGES:
            refuse(f"--mode apply runs every stage ({', '.join(STAGES)}); asked: {a.stages}")
    if a.mode == "drift-check" and (a.config is None or a.stages != ",".join(STAGES)):
        refuse("--mode drift-check plans every stage of the installed inputs: it needs --config, and no --stages")
    if a.mode == "approvals-table" and (a.config is None or a.stages != ",".join(STAGES)):
        refuse("--mode approvals-table runs Terraform alone on the installed inputs: it needs --config, and no --stages")
    if a.mode == "bootstrap" and [s for s in STAGES if s in stages] not in BOOTSTRAP_STAGES:
        refuse(f"--mode bootstrap runs the stages from core up to any one, with none skipped ({', '.join(STAGES)}; asked: {a.stages}): "
               "each reads what the ones before it made")
    built_for = built_for or package_commit()
    if not built_for:
        refuse("this copy of cap-deploy has no COMMIT: run the wheel ops/build_ops_wheel.py built for the release")
    if client is None:
        from databricks.sdk import WorkspaceClient

        client = WorkspaceClient()
    identity = client.current_user.me().user_name
    host = client.config.host
    say("start", release=a.release, env=a.env, mode=a.mode, stages=[s for s in STAGES if s in stages], identity=identity,
        dry_run=a.dry_run, discard_history=a.discard_history, job_run=a.job_run)
    job_id = job_run_check(client, a) if a.mode in WRITE_MODES else None
    ran: list[dict] = []  # each stage started: its name, conclusion and plan counts, for record_ci_runs

    work = Path(tempfile.mkdtemp(prefix="cap-deploy-", dir=work_root)).resolve()
    try:
        no_git_above(work)
        kit = work / "kit"
        build_wheel.unpack_release(Path(a.release_zip), kit)
        commit, count = build_wheel.verify_release(kit, a.release)
        say("release", commit=commit, files=count)
        if commit != built_for:
            refuse(f"the release is commit {commit}, and this cap-deploy wheel was built for {built_for}: use the wheel from the same release")
        ours = hashlib.sha256(Path(build_wheel.__file__).read_bytes()).hexdigest()
        if ours != hashlib.sha256((kit / "evals/harbor/build_wheel.py").read_bytes()).hexdigest():
            refuse("this wheel's verifier isn't the release's evals/harbor/build_wheel.py: use the wheel from the same release")
        environment_inputs(kit, a.env, a.config)
        bindir, home = work / "bin", work / "home"
        bindir.mkdir()
        home.mkdir()
        say("tools", **fetch_tools(bindir, tools or json.loads((HERE / "tools.json").read_text(encoding="utf-8")), downloader))

        def checked_values(after: str, values: dict | None = None, group_check: bool = True) -> tuple[dict, str]:
            values = values or module_values(kit, a.env, commit, clean_env(bindir, home, host), runner)
            if values["problems"]:
                refuse(f"config/{a.env}/kit.yaml{after}: " + "; ".join(values["problems"]))
            ci = values["vars"].get("core", {}).get("ci_application_id")
            if identity != ci:
                refuse(f"cap-deploy runs as the environment's cap-ci ({ci}, kit.yaml ci_client_id); this run's identity is {identity}")
            if host_of(host) != host_of(values["host"]):
                refuse(f"this run's workspace is {host}, and config/{a.env}/kit.yaml's workspace_host is {values['host']}")
            if group_check and a.mode in ("plan", "bootstrap", "apply", "drift-check"):  # before any stage
                if after:
                    where_fix: tuple[str, ...] = ("the change's kit.yaml",)
                elif record is not None and record["environment"] == a.env and record["status"] == "finished":
                    where_fix = ()  # an install's values (a bootstrap run again reads them too): a change set is the way out
                else:  # a first bootstrap, or a plan before the install finished: the bootstrap's config/<env>/
                    where_fix = (f"config/{a.env}/kit.yaml", "fix it and run install again")
                command_center_groups_check(client, values, *where_fix)
            return values, ci

        # Which inputs are installed is the record's to say (PR-2b-3a-2): with an inputs_digest, the applied ones in cap_ops.inputs, never
        # --config's version 0, which the first apply left behind. Every mode reads them. Version 0's catalog and kit_folder find them:
        # no change moves either (changes.IMMUTABLE), and the applied kit.yaml must agree.
        located = module_values(kit, a.env, commit, clean_env(bindir, home, host), runner)
        catalog = located["vars"].get("core", {}).get("catalog")
        kit_folder = located["vars"].get("core", {}).get("kit_folder")
        record_at = f"{kit_folder.rstrip('/')}/{RECORD}" if kit_folder else None
        record = read_record(client, record_at) if record_at else None
        if record is not None and record["environment"] != a.env and a.mode == "plan" and a.change is None and a.change_id is None:
            refuse(f"{record_at} records environment {record['environment']}'s install, and this run is --env {a.env}: one kit folder holds "
                   f"one environment's install, so give {a.env} a kit_folder of its own in its kit.yaml")  # the other modes refuse it too
        installed, staged = None, []
        if record is not None and record["environment"] == a.env and record.get(INPUTS_DIGEST) is not None:
            digest = record[INPUTS_DIGEST]
            if a.config is None:
                refuse(f"{record_at} names applied inputs ({INPUTS_DIGEST} {digest[:12]}), and the release carries config/{a.env}/ "
                       "itself: an environment's inputs come from one place, the bootstrap's folder and the applies after it")
            if not catalog:
                refuse(f"config/{a.env}/kit.yaml names no catalog, whose cap_ops.inputs volume holds the applied inputs {digest[:12]}")
            installed = applied_inputs(record, a.env, catalog, kit / "config" / a.env)
            # with --change, planned_change puts the change's whole tree in place; the values are read from the applied kit.yaml first
            plain_rest = a.change is None and a.change_id is None
            staged = put_inputs(
                kit, a.env, installed, f"the applied inputs {digest[:12]}", rest=plain_rest,
                work=work if plain_rest else None,
                tf_env=clean_env(bindir, home, host) if plain_rest else None,
                runner=runner if plain_rest else None,
            )
            located = module_values(kit, a.env, commit, clean_env(bindir, home, host), runner)
            moved = [k for k, v in (("catalog", catalog), ("kit_folder", kit_folder)) if located["vars"].get("core", {}).get(k) != v]
            if moved:
                refuse(f"the applied inputs {digest[:12]} move kit.yaml's {' and '.join(moved)}, which no change does: they aren't what "
                       "an apply wrote")
            say("applied_inputs", inputs_digest=digest, files=len(installed), source=str(VOLUMES / catalog / OPS_SCHEMA / INPUTS_VOLUME
                                                                                         / a.env / digest))
        values, ci = checked_values("", located, group_check=a.change is None and a.change_id is None)  # a change's own kit.yaml is checked
        warehouse = values.get("warehouse")  # the installed kit.yaml's: a change never picks the warehouse its own approval is read on
        if a.change_id is not None:  # the Job's form: the drafts' path built from a checked id (PR-2b-3a)
            if not catalog:
                refuse(f"--change-id: config/{a.env}/kit.yaml names no catalog, whose cap_ops volume holds the drafts")
            a.change = str(VOLUMES / catalog / OPS_SCHEMA / CHANGES_VOLUME / a.change_id)
        if a.mode in ("apply", "approvals-table", "drift-check"):
            if record is None or record["status"] != "finished" or record["environment"] != a.env:
                refuse(f"--mode {a.mode} works on a finished install of {a.env}, and {record_at}'s record is "
                       + ("none" if record is None else f"{record['environment']}'s, {record['status']}"))
            if a.mode == "apply" and record.get(APPLIED_CHANGE) == a.change_id and record["release"] == a.release:
                if ADMIN_CODE in record and record[ADMIN_CODE] is None:  # its upgrade applied, and the command center's code is owed
                    command_center_groups_check(client, values)  # this resume deploys the app the installed kit.yaml names
                    say("resume", applied_change=a.change_id, release=a.release, owed="admin_code",
                        reason="the record names this change applied, with the command center's code from its release not yet deployed: "
                               "only that step runs, under the approval that applied it (nothing is planned or read again)")
                    if not admin_code(client, host, bindir, home, kit, values["target"], values["vars"].get("admin", {}), runner, record_at,
                                      a.release, a.change_id, plan_run=a.plan_run):
                        say("done", ok=False, failed="admin_code", applied=True)
                        return 1
                    say("done", ok=True, commit=commit, target=values["target"], resumed="admin_code")
                    return 0
                say("done", ok=True, already_applied=a.change_id, release=a.release, applied_at=record.get(APPLIED_AT),
                    note="the record names this change on this release: nothing is planned, checked or written again")
                return 0
            if a.mode == "apply" and TABLE_PIN not in record:
                refuse(f"{record_at} pins no approvals table: run the bootstrap notebook's approvals-table first, which creates it on an "
                       "install from before it and pins it")
        if a.mode == "approvals-table":
            return approvals_table(a, kit, ci, client, host, bindir, home, work, runner, values, catalog, record_at, record, commit)
        if a.change is not None:  # the applied inputs passed; the change's are read the same way, and the stages plan with them
            before = record
            change, new_tree = planned_change(a, kit, before, record_at, catalog, work, clean_env(bindir, home, host), runner, installed,
                                              staged)
            values, ci = checked_values(" after the change")
        study_groups = study_warehouse_permissions(kit, a.env, values, client) if "core" in stages and a.mode != "remove" else {}
        warehouse_scope = None
        if "core" in stages and a.mode in ("apply", "plan", "drift-check") and (study_groups or located.get("study")):
            warehouse_scope = study_warehouse_scope(client, a.env, located, values, study_groups)
            say("study_warehouse_scope", scope=warehouse_scope)

        def recheck_warehouse():
            if study_warehouse_scope(client, a.env, located, values, study_groups) != warehouse_scope:
                refuse("warehouse access changed during planning, approve a fresh plan")

        if a.mode == "apply":
            approved = approved_envelope(client, a, job_id, change, study_groups=study_groups, warehouse_scope=warehouse_scope)
            approval_of(client, warehouse, catalog, before, a, change, approved)
        target = values["target"]
        if a.mode == "remove" and (target == "dev" or a.env == "dev"):
            refuse("--mode remove never runs on the kit's own dev environment (target dev): it removes an adopter's install")
        say("values", target=target, bundles={b: sorted(v) for b, v in values["vars"].items()})
        if a.mode == "remove":
            if record is not None and record["environment"] != a.env:
                refuse(f"{record_at} records environment {record['environment']}'s install, and this run is --env {a.env}: remove mode "
                       "removes only the install its record names")
            if record is not None and record["release"] != a.release:
                refuse(f"{record_at}: environment {a.env}'s install is release {record['release']} (commit {record['commit']}), "
                       f"{record['status']}, and this run's release is {a.release}. remove mode removes an install with the release it "
                       "was installed with, whose bundles and Terraform match what's there. A started install moves to another release "
                       "with the bootstrap notebook's reopen first")
            say("install_record", path=record_at, found=record is not None, **({} if record is None else {
                "status": record["status"], "terraform": "never applied" if TF_APPLY in record and record[TF_APPLY] is None else
                f"an apply started at {record[TF_APPLY]}" if record.get(TF_APPLY) else "not recorded"}))
            for stage in REMOVE_ORDER:
                if stage == "terraform":
                    ok = terraform_stage(kit, a.env, ci, client, host, bindir, home, work, runner, "remove", a.dry_run, record=record,
                                         record_at=record_at)
                    failed = "" if ok else "terraform"
                else:
                    failed = bundle_remove(stage, kit, target, values["vars"].get(stage, {}), client, host, bindir, home, runner, a.dry_run)
                if failed:
                    say("done", ok=False, failed=failed)
                    return 1
            if a.dry_run:
                say("state_project", would_purge=TFSTATE_PROJECT, exists=project_exists(client))
                say("install_record", would_delete=record_at, exists=bool(record_at) and not gone(client, record_at))
                say("done", ok=True, dry_run=True, commit=commit, target=target)
                return 0
            if not remove_state_project(client):
                say("done", ok=False, failed="state_project")
                return 1
            if not remove_record(client, values["vars"].get("core", {}).get("kit_folder")):
                say("done", ok=False, failed="install_record")
                return 1
            queued_after(client, job_id, a.job_run)
            say("done", ok=True, commit=commit, target=target, removed=REMOVE_ORDER)
            return 0
        if a.mode != "apply":
            approved = None
        record_at = install_record(client, kit_folder, a.env, a.release, commit) if a.mode == "bootstrap" else None

        stages_run = [s for s in STAGES if s in stages]
        stage_mode = "plan" if a.mode == "drift-check" else a.mode  # the drift check's stages run exactly plan mode's commands
        # --change in plan mode: each stage's pairs, for the envelope (PR-2b-2)
        planned: dict | None = {} if a.change is not None and a.mode == "plan" else None
        planned_drift: list[str] = []
        for bundle in stages_run:
            stage = {"stage": bundle, "conclusion": "failure"}  # until it ends well: a refusal or a crash inside it leaves it so
            ran.append(stage)
            if bundle == "terraform":
                if not terraform_stage(kit, a.env, ci, client, host, bindir, home, work, runner, stage_mode, record_at=record_at,
                                       release=a.release, catalog=catalog, planned_pairs=planned, approved=approved, tally=stage,
                                       ran=ran):
                    say("done", ok=False, failed="terraform")
                    return 1
                if a.mode == "bootstrap" and not pin_table(client, record_at, a.release, catalog):  # PR-2b-3a: the table apply trusts
                    say("done", ok=False, failed="install_record")  # the record changed under this run (pin_table says how)
                    return 1
                stage["conclusion"] = "success"
                continue
            failed = bundle_stage(bundle, stage_mode, kit, target, values["vars"].get(bundle, {}), client, host, bindir, home, work, runner,
                                  planned, approved, upgrade=a.mode == "apply" and change.tree[0] != change.base[0],
                                  tally=stage, drift_out=planned_drift if planned is not None else None,
                                  study_groups=study_groups if bundle == "core" else None,
                                  recheck_warehouse=recheck_warehouse if warehouse_scope and bundle == "core" else None)
            if not failed and a.mode == "bootstrap" and bundle == "admin":
                failed = app_ready(client, host, bindir, home, kit, values["vars"].get("admin", {}), runner)
            if failed:
                say("done", ok=False, failed=failed)
                return 1
            stage["conclusion"] = "success"
        if record_at and stages_run == STAGES and not finish_record(client, record_at, a.release):
            say("done", ok=False, failed="install_record")
            return 1
        if a.mode == "apply":  # the writes after the stages, in the design's order: the inputs, then the record, last
            apply_at = f"{kit_folder.rstrip('/')}/{RECORD}"
            digest = write_inputs(catalog, a.env, new_tree, a.job_run, client=client)
            if digest != change.tree[1]:
                refuse(f"the inputs written give digest {digest[:12]}, and the change's tree is {change.tree[1][:12]}")
            # an upgrade owes the command center's code, and so does an apply after one whose step failed (still null)
            owed = change.tree[0] != change.base[0] or (ADMIN_CODE in before and before[ADMIN_CODE] is None)
            if not applied_record(client, apply_at, before, a.release, commit, digest, a.change_id, owed):
                say("done", ok=False, failed="install_record")
                return 1
            # last, after the record: what's applied stays applied, and a failure here fails the run with the step still owed
            if owed and not admin_code(client, host, bindir, home, kit, target, values["vars"].get("admin", {}), runner, apply_at,
                                       a.release, a.change_id, plan_run=a.plan_run):
                for stage in ran:  # the app may still run the previous release's code, so its stage didn't end well
                    if stage["stage"] == "admin":
                        stage["conclusion"] = "failure"
                say("done", ok=False, failed="admin_code", applied=True)
                return 1
        if planned is not None:
            # What the approver signs (PR-2b-2): every stage planned, each one's pairs, and the hash binding them to the release, the
            # change's base and its tree. Approve mode (2b-3) takes only an envelope of every stage, read from its hashed stage names
            # (envelope.complete), never from a flag beside them.
            fields = envelope.envelope(a.release, change.base, change.tree, {s: planned.get(s, []) for s in stages_run},
                                       reader_scope_sha256=envelope.reader_scope(study_groups, warehouse_scope))
            say("envelope", **fields)
            say("card", **plan_card(client, a, change, fields, planned_drift))
        if a.mode == "drift-check":  # a plan of what's installed: any count is a difference between the workspace and its release
            drift = [s["stage"] for s in ran if any(s.get(k) for k in ("add", "change", "delete"))]
            say("done", ok=True, commit=commit, target=target, drift=drift,
                note="no drift: the workspace matches the installed release and inputs" if not drift else
                     "drift: the workspace differs from the installed release and inputs in these stages; read each stage's plan above")
            return 0
        say("done", ok=True, commit=commit, target=target)
        return 0
    finally:
        if ran and a.mode == "drift-check":  # a stage failed: the ones after it get a failure row (no counts), not last night's rows
            reached = {s["stage"] for s in ran}
            missed = [s for s in STAGES if s not in reached]
            if missed:
                first = next((s["stage"] for s in ran if s["conclusion"] == "failure"), ran[-1]["stage"])
                ran.extend({"stage": s, "conclusion": "failure"} for s in missed)
                say("not_reached", stages=missed, reason=f"not reached: {first} failed")
        if ran and a.mode in CI_RUN_MODES and not a.dry_run:  # a stage started, so the values are read: their catalog and warehouse
            record_ci_runs(client, a.mode, catalog, warehouse, a.release, commit, host, job_id, a.job_run, ran, getattr(a, "run_trigger", None),
                           a.change_id)  # only apply takes one: a bootstrap and a drift check refuse --change-id
        shutil.rmtree(work, ignore_errors=True)
