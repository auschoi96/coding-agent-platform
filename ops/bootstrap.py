# Databricks notebook source
# MAGIC %md
# MAGIC # Coding-agent platform kit: the admin steps
# MAGIC
# MAGIC **New to the kit? Read `docs/start-here.md` in the release zip first** (10 minutes, with a glossary of every kit word).
# MAGIC
# MAGIC **What this is.** The kit puts your company's coding agents behind your Databricks workspace: every request goes through one gateway
# MAGIC you own, to the models you chose, and every change to the setup is a proposal that a person approves. This notebook is the one-time
# MAGIC install, and later the upgrades.
# MAGIC
# MAGIC **What you'll do.** Upload the release zip, paste its anchor, and run it: about 25 minutes of your time once the prerequisites are
# MAGIC ready, mostly waiting for the installer.
# MAGIC
# MAGIC **What it won't do.** It verifies the release against your anchor and runs its checks before it creates anything beyond the folder
# MAGIC that holds the zip. It starts the Job that deploys the kit only when every check passes. It never shows or asks for a secret.
# MAGIC It stops for a word from you before it accepts a change to the kit's settings or a trace table in another catalog. If it stops
# MAGIC partway, its last line says what to do next.
# MAGIC
# MAGIC This notebook does only the steps that need a workspace, metastore or account admin: the kit's service principals and their
# MAGIC access, its release store, and the Job that deploys it. Everything else is in the **cap-admin** app. Run it as a workspace admin,
# MAGIC on serverless. Import it from the release you downloaded (`ops/bootstrap.py` in `cap-kit-<sha12>.zip`), each release to its own
# MAGIC path, `cap-bootstrap-<sha12>`.
# MAGIC
# MAGIC - **First install:** set **mode** to `install` and Run all. It makes the volume `<catalog>.cap_ops.releases`, which only you write,
# MAGIC   and asks for the release. Upload the release zip there (Catalog Explorer, the volume, **Upload to this volume**), paste its anchor
# MAGIC   in **release**, type **warehouse** and **trace_table**, and Run all again.
# MAGIC - **Upgrade:** paste the new release's anchor in **release**, set **mode** to `upgrade`, Run all, then approve and apply in cap-admin.
# MAGIC - **Not sure:** leave **mode** on `check` and Run all. It changes nothing and says which of these you need.
# MAGIC - **Anything else** (an install that stopped partway, a removal, the fallbacks for approve and apply): a row names it, in the
# MAGIC   recovery notebook, `ops/recovery.py` from the same release.
# MAGIC
# MAGIC The output starts with three lines: the status, the next step and a link. Below them come the rows that need you, then every row.
# MAGIC
# MAGIC **Why each step is here and not in the app:**
# MAGIC - The kit's service principals, cap-ci in `admins`, your run-as on cap-ci and cap-trial's secret need a workspace admin before
# MAGIC   cap-ci exists, and an app can't hold the scopes they need.
# MAGIC - The approvers group is an account group, made through this workspace.
# MAGIC - Grants on `system.ai_gateway`, `system.billing` and the trace table need a metastore admin, and the kit never manages grants on
# MAGIC   what it doesn't own.
# MAGIC - The release store, `<catalog>.cap_ops`, is yours alone: the anchor you type vouches for everything cap-ci runs, so nothing the
# MAGIC   kit deploys can write it.
# MAGIC - The Job `cap-deploy-<env>`, run as cap-ci, is yours to own, so the app can only start its plans and applies.
# MAGIC
# MAGIC **The widgets:**
# MAGIC - **mode:** `check` (reads only), `install` or `upgrade`.
# MAGIC - **release:** the anchor (the SHA-256 in `cap-kit-<sha12>.manifest.sha256` on the release page). Type it from there, never from
# MAGIC   anything this notebook shows.
# MAGIC - **catalog:** where the kit lives (default: the metastore's default catalog).
# MAGIC - **env:** the environment's name (default `prod`).
# MAGIC - **warehouse** and **trace_table:** typed for a first install, never guessed, then read from the environment's `kit.yaml`.
# MAGIC   Type `unavailable` in **trace_table** to skip trace reads. Shared tracing stays unchanged. There are no trace sessions or
# MAGIC   transcript-dependent features until a trace table is configured. For an installed kit, use an approved config change set.
# MAGIC - **confirm:** the word a stop asks for, such as `accept 1a2b3c4d5e6f for prod`, naming what it accepts. A `yes`, or a word for
# MAGIC   another release, accepts nothing.
# MAGIC
# MAGIC **What install makes, and stops on:**
# MAGIC - It first checks the release against the anchor, then runs the release's pre-flight checks (`docs/prerequisites.md`).
# MAGIC - Then it makes the kit's four service principals (cap-ci, cap-probe, cap-eval, cap-trial), their access, cap-trial's secret, the
# MAGIC   approvers group (you its first member) and the environment's inputs.
# MAGIC - It stops for the confirm word wherever the config would change or a trace table sits in another catalog.
# MAGIC - Only when every check passes does it make `cap-deploy-<env>` and start its first run, watching it to the end.
# MAGIC
# MAGIC **Upgrade** stores the new release, drafts the upgrade as a change set (`up-<from12>-<to12>`) and has `cap-deploy-<env>` plan it.
# MAGIC It approves and applies nothing: that's yours, in cap-admin's Change sets page.

# COMMAND ----------

# MAGIC %pip install -q databricks-sdk==0.168.0

# COMMAND ----------

# MAGIC %python
# MAGIC dbutils.library.restartPython()

# COMMAND ----------

import base64
import hashlib
import io
import json
import re
import secrets
import subprocess
import sys
import tempfile
import time
import types
import zipfile
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path

from databricks.sdk.core import Config
from databricks.sdk.errors import Aborted, DatabricksError, NotFound, PermissionDenied, ResourceConflict
from databricks.sdk.service.catalog import Secret, VolumeType
from databricks.sdk.service.iam import GrantRule, Patch, PatchOp, PatchSchema, RuleSetUpdateRequest
from databricks.sdk.service.sql import StatementParameterListItem
from databricks.sdk.service.workspace import ExportFormat, ImportFormat
from google.protobuf.timestamp_pb2 import Timestamp

SCHEMA, VOLUME = "cap_ops", "releases"
# cap_ops' volumes, all the admin's own (PR-10d): the stored releases (cap-ci reads them), each environment's applied inputs, one
# immutable folder per digest that cap-deploy's apply mode (PR-2b) writes (cap-ci reads and writes), and the change sets drafted for
# approval (cap-ci reads them). REMOVAL_LEAVES names each; a test keeps them equal.
INPUTS_VOLUME, CHANGES_VOLUME = "inputs", "changes"
KIT_VOLUMES = {VOLUME: ["READ_VOLUME"], INPUTS_VOLUME: ["READ_VOLUME", "WRITE_VOLUME"], CHANGES_VOLUME: ["READ_VOLUME"]}
# Who else reads cap_ops, besides cap-ci (KIT_VOLUMES), one add-only list for one function (ops_access): (who, row, securable, the object
# under cap_ops, "" for the schema itself, privileges). The approvers group reads change sets and applied inputs as the people who open
# the command center's Change sets page (its OBO SQL lists and reads them); cap-eval reads the stored releases and inputs, and reads and
# writes change sets, for the draft Job (the owner approved this list; never ALL_PRIVILEGES, never WRITE_VOLUME on releases or inputs,
# nothing for the command center's own service principal). cap_ops is the bootstrap's own, outside Terraform: a databricks_grant there
# would be authoritative for its principal (#203), so the notebook only adds.
OPS_ACCESS = (
    ("approvers", "grant approvers cap_ops", "schema", "", ["USE_SCHEMA"]),
    ("approvers", "grant approvers inputs", "volume", INPUTS_VOLUME, ["READ_VOLUME"]),
    ("approvers", "grant approvers changes", "volume", CHANGES_VOLUME, ["READ_VOLUME"]),
    ("cap-eval", "grant cap-eval cap_ops", "schema", "", ["USE_SCHEMA"]),
    ("cap-eval", "grant cap-eval releases", "volume", VOLUME, ["READ_VOLUME"]),
    ("cap-eval", "grant cap-eval inputs", "volume", INPUTS_VOLUME, ["READ_VOLUME"]),
    ("cap-eval", "grant cap-eval changes", "volume", CHANGES_VOLUME, ["READ_VOLUME", "WRITE_VOLUME"]),
)
RUN_ONCE = "Run install or upgrade once: it grants them."  # what a missing OPS_ACCESS grant says to do, on an install from before it
SECRETS, TRIAL_SECRET, FAITHFULNESS_HMAC_SECRET = "cap_secrets", "cap_trial_oauth", "cap_faithfulness_hmac"
CLIENTS_INSTALLER = "cap_gateway/clients/clients/install.sh"  # Terraform publishes it (clients.tf)
EXPIRY_TABLE = "cap_obs.secret_expiry"  # Terraform's (command_center.tf); the admin appends to it as a secret_recorder
# bundles/core/resources/schemas.yml's schemas, and cap-deploy's install record under the kit folder (ops/cap_kit_ops/deploy.py RECORD),
# which cap-deploy writes before its first stage: on a re-run, pre-flight check 3 doesn't count the install's own. Tests keep both equal.
KIT_SCHEMAS = ("cap_gateway", "cap_obs", "cap_traces", "cap_skills_beta", "cap_skills_stable", "cap_evals", "cap_images", "cap_assistant")
INSTALL_RECORD = ".cap-deploy/install.json"
NO_RECORD = "no install record at"  # install_of's reason when there's none: the one case where reopen says to run install
# The record's fields, as cap-deploy reads it (deploy.py RECORD_FIELDS, REOPENED and REOPEN_ENTRY; a test keeps them equal): reopen
# writes only a record cap-deploy accepts.
INSTALL_RECORD_FIELDS = {"environment", "release", "commit", "status", "started_at", "finished_at"}
REOPENED, REOPEN_ENTRY = "reopened_from", {"release", "commit", "at", "by"}
TF_APPLY = "terraform_apply_started_at"  # cap-deploy's: null until its first Terraform apply, absent in older records; reopen keeps it
INPUTS_DIGEST = "inputs_digest"  # cap-deploy's (PR-10d): the applied inputs' digest; absent until apply mode's first apply (version 0)
OWN_CONFIG = "published: this install's, unless someone has published another since"  # pre-flight 6 on a re-run (4a)
SERVICE_PRINCIPALS = ["cap-ci", "cap-probe", "cap-eval", "cap-trial"]
CI_CATALOG_GRANTS = ["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"]  # dev's, read 2026-11-22
RUN_AS_ROLE = "roles/servicePrincipal.user"
MANAGER_ROLE = "roles/servicePrincipal.manager"
# PR-2b: the account group whose direct members approve this environment's change sets. Unity Catalog grants nothing to a workspace-
# local group, so it's an account group, made through the workspace's proxy to the account SCIM API, and named with the workspace ID,
# since account group names are account-wide. Terraform's local.approvers_group (change_approvals.tf) grants it the approvals table by
# this name; a test keeps them equal.
APPROVERS = "cap-approvers-{workspace_id}-{env}"
# Account group for blind human faithfulness reviewers (Release Y): created empty by prepare/upgrade (never auto-adding the running admin),
# granted USE_CATALOG (cap-deploy), USE_SCHEMA on cap_evals, SELECT on faithfulness_review, and SELECT+MODIFY on faithfulness_answers only.
REVIEWERS = "cap-reviewers-{workspace_id}-{env}"
COMMAND_CENTER = "cap-admin"  # bundles/admin's app: its service principal starts plan and apply runs of cap-deploy-<env> (M7)
CC_RUNS = "CAN_MANAGE_RUN"  # all it holds on the Job: spike c read reset, update and the ACL as 403 for it
# cap-deploy's record fields since PR-2b-3a (deploy.TABLE_PIN, APPLIED_CHANGE, APPLIED_AT), which reopen and pre-flight check 6 read:
# the approvals table's pin, and the last change applied. CHANGE_ID is changes.CHANGE_ID; a test keeps them equal.
TABLE_PIN, APPLIED_CHANGE, APPLIED_AT = "approvals_table_id", "applied_change", "applied_at"
ADMIN_CODE = "admin_code_at"  # deploy.ADMIN_CODE (PR-2b-3a-2): null while an upgrade's command-center code is still owed
CHANGE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
UC_TABLE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# PR-2b-3b: change sets approved and applied from here.
RUN_ID = re.compile(r"[0-9]{1,30}")
SCIM_ID = re.compile(r"[0-9]{1,30}")  # a SCIM ID, as approvals.read_members takes the approvers group's
APPROVALS_TABLE = "cap_obs.change_approvals_v1"
ENVELOPE = "ops/cap_kit_ops/envelope.py"  # the release's own reader of a plan envelope (PR-2b-2), loaded by its MANIFEST hash
APPROVALS_PY = "ops/cap_kit_ops/approvals.py"  # the release's own approval checks (PR-2b-1a), loaded the same way: approve and repin
CHANGES_PY = "ops/cap_kit_ops/changes.py"  # the release's own change-set format (PR-10a): upgrade drafts its change with it, never its own copy
# hold what they accept to apply's rules, read by the same code
APPROVE_HOURS = 24  # approvals.APPROVAL_HOURS: a plan run is approved only this soon after it ended
# The eval run an approval may link (change_approvals_v1.verdict_id): a harbor_gate_results run_id (job-<Job run ID>), checked to exist as
# the approver. The command center's Approve checks it the same way (bundles/admin/app/server/changes.ts).
GATE_TABLE = "cap_evals.harbor_gate_results"
VERDICT_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
ACCOUNT_GROUPS = "/api/2.0/account/scim/v2/Groups"
GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group"
PATCH_OP = "urn:ietf:params:scim:api:messages:2.0:PatchOp"
GROUP_MANAGER = "roles/group.manager"
SECRET_DAYS, SECRET_WARN_DAYS = 90, 14
ENVIRONMENT = re.compile(r"[a-z][a-z0-9-]{0,39}")  # cap-deploy's, which is infra/terraform/workspace's
ACCOUNT_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# The main notebook offers what an install and its upgrades need; the recovery notebook (ops/recovery.py, from the same release) offers
# the rest, nothing removed (why-admin.md, Austin 2026-11-30). main() knows every mode; each notebook offers its own.
MAIN_MODES = ["check", "install", "upgrade"]
RECOVERY_MODES = ["check", "prepare", "reopen", "remove", "approve", "apply", "approvals-table", "repin"]
MODES = MAIN_MODES + [m for m in RECOVERY_MODES if m not in MAIN_MODES]
RECOVERY_NOTEBOOK = "ops/recovery.py"
MAIN_WIDGETS = ("mode", "release", "catalog", "env", "warehouse", "trace_table", "confirm")  # each one's reason: the notebook's first cell
RECOVERY_WIDGETS = ("account", "adopt", "change", "plan_run", "verdict")  # the recovery notebook's, on top of the main notebook's
# An older release's main notebook made these; an import over it keeps its widgets, so its first code cell removes them (developers
# is now the app's: kit.yaml's model_service_users, by a config change set, with the admin as the first render's default).
LEGACY_WIDGETS = ("account", "adopt", "developers", "change", "plan_run")
SDK_PIN = "databricks-sdk==0.168.0"  # the %pip cell's, which cap-deploy's Job installs too (a test keeps them equal)
# The nightly drift check (cap-deploy's drift-check mode): the Job's schedule, shipped paused. Resuming it is the admin's choice, on the
# Job's page (Schedules & Triggers) or with jobs update; every reset here keeps that choice, and a removal pauses it.
DRIFT_CRON = "0 30 3 * * ?"  # 03:30 UTC daily
DEPLOY_JOB_TIMEOUT = 3600  # s, queue time included: each stage's first deploy took at most 255 s on the scratch workspace (PR-4b-1)
WATCH_MARGIN = 900  # s the watch outlasts the Job's own timeout, so a run the Job times out is seen to end
SHOWN_CHANGES = 5  # a step's change keys shown, the rest counted
# An environment's inputs: cap-deploy's --config takes exactly these from releases/config/<env>/ (ops/cap_kit_ops/deploy.py INPUTS).
INPUT_FILES = ["kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json"]
KIT_SERVICES = re.compile(r"[.]cap_gateway[.]coding_(default|fast|codex)$")  # the quickstart's jq filter: the kit's three services
KILL_SWITCH = b'{\n  "killed_model_services": []\n}\n'  # dev's file, empty: no service of a new environment is killed
# The catalog and the trace table go into the kit's views' SQL unquoted, as cap-ci: plain names only. Terraform's kit_sql_patterns
# (infra/terraform/workspace/kit.tf) are these, plus a backticked trace-table part, which the notebook refuses since it splits the
# name for its grants and its system-catalog check. tests/ops keeps them in step, so a name the notebook accepts the plan accepts.
NAME = r"[A-Za-z0-9_]+"
CATALOG = re.compile(NAME)
TABLE = re.compile(rf"{NAME}\.{NAME}\.{NAME}")
TRACE_UNAVAILABLE = "unavailable"
TRACE_NOTICE = ('With trace_table set to "unavailable", the kit skips trace reads and leaves shared tracing unchanged. '
                "There are no trace sessions or transcript-dependent features until a trace table is configured.")
SHA256 = re.compile(r"[0-9a-f]{64}")
# docs/prerequisites.md's pre-flight block: its checks, and the lists it loops over (a test keeps these equal to the block's)
CHECKS = tuple(range(1, 17))
PREVIEWS = ["unity_gateway_managed_config", "ai_gateway_ga_ws", "unity_ai_gateway_service_policies", "governed_vibe_coding",
            "agent_monitoring", "genie_uc_skills"]
MODELS = ["claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5", "gpt-6-2-sol", "gpt-6-1-sol", "gpt-6-3-astra"]
SYSTEM_SCHEMAS = ["system.ai_gateway", "system.billing"]
MANIFEST = "MANIFEST"
VERIFIER = "evals/harbor/build_wheel.py"  # the release's own verifier: it runs only once the anchor vouches for its bytes
WHEEL_BUILDER = "ops/build_ops_wheel.py"
NOTEBOOK = "ops/bootstrap.py"
CELL = "# COMMAND " + "-" * 10  # Databricks notebook source's cell separator line
LARGEST_MANIFEST = 16 << 20
COMMENT = "Coding-agent platform kit: releases and install values, written by the bootstrap notebook as the workspace admin"


class Stop(Exception):
    """A step that can't go on. The notebook says why and what to do, and does nothing after it."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def step(rows: list, name: str, result: str, detail: str, fix: str = "") -> None:
    rows.append({"step": name, "result": result, "detail": detail, "fix": fix})


def owned_by(owner: str | None, what: str, admin: str) -> None:
    if owner != admin:
        raise Stop(f"{what} exists and is owned by {owner}, not you: the kit's release volume and secrets must be yours. Ask its owner "
                   "to hand it over, or pick another catalog")


def admin_schema(client, catalog: str, name: str, admin: str, write: bool, rows: list, label: str) -> bool:
    """<catalog>.<name>, the admin's own, created through the API (never SQL, which sets an owner property no API clears). check only
    reads; prepare creates it. True once it exists."""
    schema = f"{catalog}.{name}"
    try:
        owned_by(client.schemas.get(schema).owner, f"Schema {schema}", admin)
        step(rows, label, "ALREADY", schema)
    except NotFound:
        if not write:
            step(rows, label, "TODO", f"{schema} doesn't exist yet", "Run with mode install (or upgrade): it creates it.")
            return False
        client.schemas.create(name=name, catalog_name=catalog, comment=COMMENT)
        step(rows, label, "DONE", f"created {schema}")
    return True


def release_volume(client, catalog: str, admin: str, write: bool, rows: list) -> bool:
    """cap_ops' volumes (KIT_VOLUMES), the admin's own. check only reads; prepare creates what's missing. True once the releases volume
    exists, which the rest of the run reads; the inputs and changes volumes (PR-10d) are each a row of their own."""
    if not admin_schema(client, catalog, SCHEMA, admin, write, rows, "schema"):
        return False
    found = {}
    for name in KIT_VOLUMES:
        volume, label = f"{catalog}.{SCHEMA}.{name}", "volume" if name == VOLUME else f"{name} volume"
        try:
            owned_by(client.volumes.read(volume).owner, f"Volume {volume}", admin)
            step(rows, label, "ALREADY", volume)
            found[name] = True
        except NotFound:
            if not write:
                step(rows, label, "TODO", f"{volume} doesn't exist yet", "Run with mode install (or upgrade): it creates the volume.")
                found[name] = False
                continue
            client.volumes.create(catalog_name=catalog, schema_name=SCHEMA, name=name, volume_type=VolumeType.MANAGED, comment=COMMENT)
            step(rows, label, "DONE", f"created {volume}")
            found[name] = True
    return found[VOLUME]


def uploads(inbox: Path) -> list[Path]:
    return sorted(p for p in inbox.iterdir() if p.suffix == ".zip" and p.is_file() and not p.is_symlink())


def manifest_of(data: bytes) -> bytes | None:
    """A zip's MANIFEST, read as data. None for anything that isn't a readable zip holding one."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            info = z.getinfo(MANIFEST)
            return z.read(info) if info.file_size <= LARGEST_MANIFEST else None
    except Exception:  # whatever was uploaded, a zip that can't be read just isn't the release
        return None


def find_release(inbox: Path, anchor: str) -> tuple[Path, bytes] | None:
    """The uploaded zip whose MANIFEST is the anchor. The anchor comes from the content, never from the file's name. Two uploads that
    claim it stop the run rather than one being picked: the admin keeps the one from the release page."""
    found = []
    for path in uploads(inbox):
        data = path.read_bytes()
        manifest = manifest_of(data)
        if manifest is not None and sha256(manifest) == anchor:
            found.append((path, data))
    if len(found) > 1:
        raise Stop(f"{len(found)} uploaded zips claim that anchor ({', '.join(p.name for p, _ in found)}): delete all but the one you "
                   "downloaded from the release page, then run again")
    return found[0] if found else None


def anchored(z: zipfile.ZipFile, manifest: bytes, path: str) -> bytes:
    """A file of the zip whose bytes MANIFEST's one line for it vouches for. Until this returns, the file is only data."""
    digests = [fields[1] for fields in (line.split(" ", 2) for line in manifest.decode(errors="replace").split("\n"))
               if len(fields) == 3 and fields[2] == path]
    try:
        data = z.read(path)
    except KeyError:
        data = None
    if len(digests) != 1 or data is None or sha256(data) != digests[0]:
        raise Stop(f"the release's {path} isn't the one its MANIFEST lists: the zip was changed after the release was made")
    return data


def load_verifier(source: bytes) -> types.ModuleType:
    """The release's build_wheel.py as a module, compiled from the bytes just checked: the code that runs is the code that was hashed,
    with no file in between that could change."""
    module = types.ModuleType("cap_release_build_wheel")
    try:
        code = compile(source, VERIFIER, "exec")
    except (SyntaxError, ValueError) as error:  # ValueError: a NUL byte
        raise Stop(f"the release's {VERIFIER} isn't Python this notebook can run ({error}): not a release this notebook can check") from None
    exec(code, module.__dict__)
    return module


def check_release(data: bytes, anchor: str, work: Path) -> dict:
    """The whole release checked against the anchor the admin typed, then cap-deploy's wheel built from it.

    The trust chain: the anchor the admin typed from the release page, then MANIFEST (its SHA-256 must be the anchor), then MANIFEST's
    one line for evals/harbor/build_wheel.py (that file's bytes must match it), then that build_wheel.py, which unpacks the release
    and checks every file against MANIFEST (PR-0's verify_release). So the one piece of the zip that runs before the whole release is
    checked is its verifier, and only once the anchor vouches for its bytes: the release's authenticity, not yet its completeness.
    It runs in this notebook's process, with the admin's credentials, as the notebook itself does: the trust is the same.

    cap-deploy's wheel is built by the release's own ops/build_ops_wheel.py, which verify_release has just covered, in a subprocess
    with only PATH in its environment. The same release builds the same wheel, so there's no second artifact to check."""
    archive = work / "release.zip"
    archive.write_bytes(data)
    with zipfile.ZipFile(archive) as z:
        manifest = z.read(MANIFEST)
        if sha256(manifest) != anchor:
            raise Stop("the release's MANIFEST isn't the anchor you typed")
        verifier = load_verifier(anchored(z, manifest, VERIFIER))
    kit = work / "kit"
    try:
        verifier.unpack_release(archive, kit)
        commit, count = verifier.verify_release(kit, anchor)
    except SystemExit as refused:  # build_wheel's refusals end the process with their message
        raise Stop(f"the release doesn't check out: {refused.code}") from None
    out = work / "wheel"
    try:
        built = subprocess.run([sys.executable, "-I", str(kit / WHEEL_BUILDER), "--release", str(kit), "--out", str(out)],
                               env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        raise Stop("building cap-deploy's wheel from the checked release took over 10 minutes: run again") from None
    wheels = sorted(out.glob("*.whl")) if built.returncode == 0 else []
    if len(wheels) != 1:
        raise Stop(f"building cap-deploy's wheel from the checked release failed: {(built.stderr or built.stdout).strip()[-300:]}")
    return {"commit": commit, "files": count, "kit": kit, "wheel": wheels[0]}


def wheel_content(wheel: Path) -> str:
    """The SHA-256 of a wheel's RECORD, which lists every other member's SHA-256: the same for two wheels with the same members, whatever
    zlib compressed them (the wheel's own bytes depend on it). release.yml's summary shows the same value for its build."""
    with zipfile.ZipFile(wheel) as z:
        records = [n for n in z.namelist() if n.endswith(".dist-info/RECORD")]
        return sha256(z.read(records[0])) if len(records) == 1 else ""


def same_notebook(source: str, kit: Path, notebook: str = NOTEBOOK) -> bool:
    """Whether this notebook is the release's ops/bootstrap.py. A check against mistakes (a notebook imported from another release),
    not a security check: whoever could change this notebook could change this check too, so the root of trust is where the admin
    downloaded it from. The Workspace export of an imported notebook may differ in line endings and the last newline, and an import in
    the UI makes two changes of its own (clean room 4a): an environment block (`# /// script` to `# ///`) after the first line, and a
    `# MAGIC %python` cell made a plain cell. Both are undone before comparing, and nothing else is."""
    def plain(text: str) -> str:
        lines = text.replace("\r\n", "\n").rstrip("\n").split("\n")
        if len(lines) > 1 and lines[1] == "# /// script" and "# ///" in lines[2:]:
            end = lines.index("# ///", 2)
            inside = lines[2:end]  # only the two lines the UI writes: anything else (dependencies, say) stays, and is compared
            if len(inside) == 2 and inside[0] == "# [tool.databricks.environment]" and re.fullmatch(r'# environment_version = "[0-9]+"',
                                                                                                    inside[1]):
                del lines[1:end + 1]
        cells, cell = [], []
        for line in lines + [CELL]:
            if line != CELL:
                cell.append(line)
                continue
            body = [c for c in cell if c != ""]
            if body and body[0] == "# MAGIC %python":
                cell = [c[len("# MAGIC "):] if c.startswith("# MAGIC ") else "" if c == "# MAGIC" else c for c in cell if c != "# MAGIC %python"]
            cells.append("\n".join(cell).strip("\n"))
            cell = []
        return f"\n{CELL}\n".join(cells)

    return plain(source) == plain((kit / notebook).read_text())


def store(folder: Path, name: str, data: bytes, write: bool) -> str:
    """One checked file into releases/<anchor>/, read back after writing. A copy there with other bytes is replaced, so what's stored
    is always what this run checked (cap-deploy checks it against the anchor again before using it). A run that stops between the
    zip and the wheel leaves the zip alone, which cap-deploy can't use without its wheel; the next prepare stores what's missing."""
    target = folder / name
    if folder.exists() and not folder.is_dir():
        raise Stop(f"{folder} isn't a folder: remove it, then run it again")
    if target.exists() and not target.is_file():
        raise Stop(f"{target} isn't a file: remove it, then run it again")
    if target.is_file() and sha256(target.read_bytes()) == sha256(data):
        return "ALREADY"
    if not write:
        return "TODO"
    replaced = target.exists()
    folder.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    if sha256(target.read_bytes()) != sha256(data):
        raise Stop(f"{target} reads back differently from what was written: run it again, which stores what's missing")
    return "REPLACED" if replaced else "DONE"


def instant(text: str | None) -> datetime:
    """An API time ("2026-12-15T12:00:00Z", maybe with fractions) as UTC. fromisoformat reads a "Z" only from Python 3.11."""
    found = re.match(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)", text or "")
    if not found:
        raise Stop(f"can't read the time {text!r}")
    return datetime.strptime(found[1], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)


def workspace_account(client) -> tuple[str | None, str]:
    """The account ID the workspace names in its /.well-known/databricks-config, and why not when it can't be read. SDK 0.168.0's
    Config() fills config.account_id from it at init when it has the host then, but on a serverless notebook it was empty with no
    warning logged (2026-11-22), so the endpoint is read here too, through the client: the workspace's own host, which gets the
    notebook's credentials on every call anyway. (The SDK's unauthenticated get_host_metadata is marked experimental.)"""
    if client.config.account_id:
        return client.config.account_id, ""
    try:
        return client.api_client.do("GET", "/.well-known/databricks-config").get("account_id"), ""
    except Exception as error:  # the widget is the fallback; the row names the error's class
        return None, type(error).__name__


def account_of(found: str | None, typed: str, recorded: str | None, why: str = "") -> tuple[str, str]:
    """The account ID and where it came from: the workspace's host metadata (workspace_account), else the account widget. Two that
    disagree, or one other than the recorded, stop the run."""
    found, typed = (found or "").strip(), typed.strip()
    if found and typed and found != typed:
        raise Stop(f"the recovery notebook's account widget says {typed}, and the workspace says its account is {found}: clear the widget, "
                   "or check it")
    account, source = (found, "the workspace's host metadata") if found else (typed, "the recovery notebook's account widget")
    if not account:
        raise Stop(f"the workspace's account ID wasn't read ({why or 'its host metadata names none'}): type it in the recovery notebook's account widget "
                   "(ops/recovery.py, mode prepare; the account console shows it)")
    if not ACCOUNT_ID.fullmatch(account):
        raise Stop(f"{account!r} isn't an account ID (a lowercase UUID)")
    if recorded and recorded != account:
        raise Stop(f"this environment's identities record names account {recorded}, not {account}: it's another account's record")
    return account, source


def read_record(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        record = json.loads(path.read_text())
    except ValueError:
        raise Stop(f"{path} isn't JSON: it's this notebook's record of the kit's service principals, which only you write") from None
    if not isinstance(record, dict) or not isinstance(record.get("service_principals", {}), dict):
        raise Stop(f"{path} isn't the identities record this notebook writes")
    return record


def write_record(path: Path, record: dict) -> None:
    data = (json.dumps(record, indent=2, sort_keys=True) + "\n").encode()
    if path.is_file() and path.read_bytes() == data:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if path.read_bytes() != data:
        raise Stop(f"{path} reads back differently from what was written: run it again")


def service_principals(client, write: bool, adopt: set[str], record: dict, save, rows: list) -> dict:
    """The kit's four SPs, found by exact display name. One the record names is ALREADY. One that's absent is created and recorded.
    One of that name that the record doesn't name (someone else's, or a lost record) stops the run, until the admin types its
    application ID into the adopt widget: an SP is never adopted silently."""
    known = record.setdefault("service_principals", {})
    for name in SERVICE_PRINCIPALS:
        found = list(client.service_principals.list(filter=f'displayName eq "{name}"'))
        mine = known.get(name)
        if len(found) > 1:
            raise Stop(f"{len(found)} service principals are named {name} (application IDs "
                       f"{', '.join(sp.application_id for sp in found)}): delete or rename all but the kit's, then run again")
        if found:
            sp = found[0]
            if mine and mine["application_id"] == sp.application_id and mine.get("id") == sp.id:
                step(rows, f"sp {name}", "ALREADY", f"application ID {sp.application_id}")
            elif mine and mine["application_id"] == sp.application_id:
                raise Stop(f"the record gives {name} the SCIM ID {mine.get('id')}, and the workspace's {name} is {sp.id}: the record "
                           "was changed, so nothing that uses it runs. Fix the record (or delete it and adopt), then run again")
            elif mine:
                raise Stop(f"the record names {mine['application_id']} as {name}, and the service principal named {name} is "
                           f"{sp.application_id}: fix the record or the workspace, then run again")
            elif sp.application_id in adopt:
                if not write:
                    step(rows, f"sp {name}", "TODO", f"application ID {sp.application_id}", "Run the recovery notebook's mode prepare to adopt it (ops/recovery.py, from the same release).")
                    continue
                known[name] = {"application_id": sp.application_id, "id": sp.id}
                save()
                step(rows, f"sp {name}", "ADOPTED", f"application ID {sp.application_id}, as you typed in the recovery notebook's adopt widget")
            else:
                raise Stop(f"a service principal named {name} exists that this notebook didn't create (application ID "
                           f"{sp.application_id}). If it's the kit's, type that ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare; if not, rename it")
        elif mine:
            raise Stop(f"the record names {mine['application_id']} as {name}, and no service principal of that name exists: it was "
                       "deleted or renamed. Remove its entry from the record to create a new one, then run again")
        elif not write:
            step(rows, f"sp {name}", "TODO", "doesn't exist yet", "Run with mode install (or upgrade): it creates it.")
        else:
            sp = client.service_principals.create(display_name=name, active=True)
            known[name] = {"application_id": sp.application_id, "id": sp.id}
            save()
            step(rows, f"sp {name}", "DONE", f"created, application ID {sp.application_id}")
    return {n: known[n] for n in SERVICE_PRINCIPALS if n in known}


def in_admins(client, ci: dict, write: bool, rows: list, save) -> None:
    """cap-ci in the workspace admins group: Terraform's coding-agent config PATCH and its grants need it, as on dev. A real privilege,
    by design (M17: the admin is the trigger). The record says whether this notebook added it ("added") or found it there ("found":
    only an adopted cap-ci can already be a member), and a found membership is shown as FOUND on every run, never as ALREADY."""
    def admins():
        groups = list(client.groups.list(filter='displayName eq "admins"', attributes="id,displayName,members"))
        if len(groups) != 1:
            raise Stop(f"this workspace has {len(groups)} groups named admins, not one")
        return groups[0]

    group = admins()
    if any(m.value == ci["id"] for m in group.members or []):
        if ci.get("admins") == "added":
            step(rows, "admins", "ALREADY", "cap-ci is in admins (this notebook added it)")
        else:
            if write:
                ci["admins"] = "found"
            step(rows, "admins", "FOUND", "cap-ci was already in admins when this notebook first looked; it didn't add it",
                 "Expected only for a cap-ci you adopted: check that its membership is the kit's.")
        return
    if not write:
        step(rows, "admins", "TODO", "cap-ci isn't in admins", "Run with mode install (or upgrade): it adds it.")
        return
    ci["admins"] = "added"  # recorded before the change: a run that stops after the patch still says who added it
    save()
    client.groups.patch(group.id, operations=[Patch(op=PatchOp.ADD, path="members", value=[{"value": ci["id"]}])],
                        schemas=[PatchSchema.URN_IETF_PARAMS_SCIM_API_MESSAGES_2_0_PATCH_OP])
    if not any(m.value == ci["id"] for m in admins().members or []):
        raise Stop("cap-ci was added to admins, and the group doesn't show it: run it again")
    step(rows, "admins", "DONE", "added cap-ci to admins")


def sp_role(client, account: str, sp: dict, sp_name: str, role: str, principal: str, who: str, label: str, write: bool, rows: list,
            denied: str = "") -> None:
    """A role on one of the kit's SPs for a principal, merged into the SP's rule set: read, merged and written back by its etag, so
    every rule already there stays (the creator's Manager rule), and a change in between is retried. A refused read or write stops
    the run, unless `denied` gives the FIX row's words for it instead."""
    name = f"accounts/{account}/servicePrincipals/{sp['application_id']}/ruleSets/default"
    proxy = client.account_access_control_proxy
    holds, lacks = ("hold", "don't hold") if who == "you" else ("holds", "doesn't hold")

    def refused(what: str) -> None:
        if not denied:
            raise Stop(f"you can't {what} {sp_name}'s rule set: a service principal's manager or an account admin can")
        step(rows, label, "FIX", f"you can't {what} {sp_name}'s rule set, so whether {who} {holds} {role} on it isn't known", denied)

    for _ in range(3):
        try:
            current = proxy.get_rule_set(name=name, etag="")
        except PermissionDenied:
            return refused("read")
        rules = list(current.grant_rules or [])
        if any(r.role == role and principal in (r.principals or []) for r in rules):
            step(rows, label, "ALREADY", f"{who} {holds} {role} on {sp_name}")
            return
        if not write:
            step(rows, label, "TODO", f"{who} {lacks} {role} on {sp_name}", "Run with mode install (or upgrade): it grants it.")
            return
        merged = [GrantRule(role=r.role, principals=list(r.principals or []) + ([principal] if r.role == role else [])) for r in rules]
        if not any(r.role == role for r in rules):
            merged.append(GrantRule(role=role, principals=[principal]))
        try:
            proxy.update_rule_set(name=name, rule_set=RuleSetUpdateRequest(name=name, etag=current.etag, grant_rules=merged))
        except (ResourceConflict, Aborted):  # most likely a moved etag (409 covers other conflicts too): read it again, three times
            continue
        except PermissionDenied:
            return refused("change")
        step(rows, label, "DONE", f"granted {who} {role} on {sp_name}, keeping its {len(rules)} rule(s)")
        return
    raise Stop(f"{sp_name}'s rule set changed three times while this step ran: run it again")


def group_managers(client, account: str, group_id: str) -> list[str] | None:
    """The principals holding Manage on an account group, from its rule set (a workspace admin gets it on the groups they create; an
    account admin manages every group without a rule), or None when the rule set can't be read."""
    try:
        current = client.account_access_control_proxy.get_rule_set(name=f"accounts/{account}/groups/{group_id}/ruleSets/default",
                                                                    etag="")
    except (PermissionDenied, NotFound):
        return None
    return sorted({p for r in current.grant_rules or [] if r.role == GROUP_MANAGER for p in r.principals or []})


def group_members(client, group_id: str) -> list[dict]:
    """An account group's direct members, read by its ID (as cap-deploy reads them at apply), not from a filtered list."""
    return list((client.api_client.do("GET", f"{ACCOUNT_GROUPS}/{group_id}") or {}).get("members") or [])


def approvers_group(client, me, account: str, env: str, write: bool, adopt: set[str], record: dict, save, rows: list) -> None:
    """PR-2b: the account group cap-approvers-<workspace_id>-<env>, whose direct members may approve this environment's change sets,
    with the admin running prepare as its first member (an empty group would mean no change could ever apply). Only a group with no
    direct user member gets the admin added: after that, who approves is its managers' choice, so another admin's prepare never joins
    it, and a removal stands. A group with members is an INFO row, whoever runs, so it never blocks install. Created through the
    workspace's proxy to the account SCIM API, recorded by its SCIM ID in identities.json (cap-deploy reads its members by that ID,
    never by name), and not assigned to the workspace, so it gives no workspace access.

    An account that doesn't let workspace admins create account groups gets a FIX row: an account admin creates it, and the admin
    adopts it by typing its ID. Adopting needs Manage on it, and a group with members or managers besides the admin isn't adopted: its
    name is predictable, so someone else could have made it and kept a say in who approves. Every other problem is a FIX row too, never
    a stop, so remove, which doesn't need the group, still runs; install and reopen wait for it (not_ready)."""
    name = APPROVERS.format(workspace_id=client.get_workspace_id(), env=env)
    mine = record.get("approvers_group")
    made_by_admin = (f"An account admin creates the account group {name} (account console, User management, Groups) with no members, "
                     "and gives you Manage on it, and no one else; then type its ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare.")

    def fix(detail: str, how: str) -> None:
        step(rows, "approvers group", "FIX", detail, how)

    try:
        listed = (client.api_client.do("GET", ACCOUNT_GROUPS, query={"filter": f'displayName eq "{name}"',
                                                                    "attributes": "id,displayName"}) or {}).get("Resources") or []
        found = [g for g in listed if g.get("displayName") == name]  # SCIM's eq is case-insensitive; the kit's name is exact
        if len(found) != len(listed):
            return fix(f"an account group whose name differs from {name} only in case exists, so {name} can't be made", "An account "
                       "admin renames or deletes it, then run it again.")
        if len(found) > 1:
            return fix(f"{len(found)} account groups are named {name} (IDs {', '.join(str(g.get('id')) for g in found)})",
                       "Delete or rename all but the kit's, then run it again.")
        if found:
            gid = str(found[0].get("id"))
            if mine and str(mine.get("id")) == gid:
                others = [p for p in group_managers(client, account, gid) or [] if p != f"users/{me.user_name}"]
                step(rows, "approvers group", "ALREADY", f"{name}, ID {gid}" + (f"; also managed by {', '.join(others)}" if others else ""))
            elif mine:
                return fix(f"the record names group {mine.get('id')} as {name}, and the account's {name} is {gid}",
                           "Fix the record or the account, then run it again.")
            elif gid in adopt:
                managers = group_managers(client, account, gid)
                if managers is None or f"users/{me.user_name}" not in managers:
                    return fix(f"{name} (ID {gid}) is an account group you don't manage, so you couldn't add approvers to it",
                               "An account admin gives you Manage on it (its Permissions tab), then run it again.")
                others = [p for p in managers if p != f"users/{me.user_name}"]
                members = [str(m.get("value")) for m in group_members(client, gid) if str(m.get("value")) != str(me.id)]
                if others or members:
                    return fix(f"{name} (ID {gid}) has {len(members)} member(s) besides you and is also managed by "
                               f"{', '.join(others) or 'no one else'}: whoever made it would keep a say in who approves",
                               "An account admin removes the other members and managers (or deletes it and makes it again, empty), "
                               "then run it again.")
                if not write:
                    step(rows, "approvers group", "TODO", f"{name}, ID {gid}", "Run the recovery notebook's mode prepare to adopt it (ops/recovery.py, from the same release).")
                    return
                record["approvers_group"] = {"name": name, "id": gid, "made": "adopted"}
                save()
                step(rows, "approvers group", "ADOPTED", f"{name}, ID {gid}, as you typed in the recovery notebook's adopt widget")
            else:
                return fix(f"an account group named {name} exists that this install's record doesn't name (ID {gid}): someone else's, "
                           "or one a lost answer left behind", "If it's this install's, made empty by an account admin or by an "
                           "earlier prepare, type that ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare; if not, have it renamed.")
        elif mine:
            return fix(f"the record names group {mine.get('id')} as {name}, and no account group of that name exists: it was deleted "
                       "or renamed", "Remove approvers_group from the record to create a new one, then run it again.")
        elif not write:
            step(rows, "approvers group", "TODO", f"{name} doesn't exist yet", "Run with mode install (or upgrade): it creates it.")
            return
        else:
            try:
                made = client.api_client.do("POST", ACCOUNT_GROUPS, body={"schemas": [GROUP_SCHEMA], "displayName": name}) or {}
            except PermissionDenied:
                return fix(f"this account doesn't let workspace admins create account groups, so {name} wasn't made", made_by_admin)
            gid = str(made.get("id") or "")
            if not gid:
                return fix(f"the account group {name} was created and its ID wasn't returned",
                           "Find it in the account console, type its ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare.")
            record["approvers_group"] = {"name": name, "id": gid, "made": "created"}
            save()
            step(rows, "approvers group", "DONE", f"created {name}, ID {gid}")
        people = [m for m in group_members(client, gid) if str(m.get("$ref") or "").startswith("Users/")]
    except PermissionDenied:
        return fix(f"you can't read or make account groups through this workspace, so {name} isn't known", "Change sets need it, "
                   "and cap-deploy reads it the same way: ask an account admin whether workspace admins may use the account groups API "
                   "here.")
    except DatabricksError as error:  # its class only: an SDK error's text can carry a response body
        return fix(f"the account groups API answered {type(error).__name__} for {name}", "Run it again; if it persists, an "
                   "account admin checks the group.")
    if people:
        mine = any(str(m.get("value")) == str(me.id) for m in people)
        step(rows, "approver", "INFO", f"{name} has {len(people)} direct member(s) who can approve; you're {'' if mine else 'not '}one",
             "" if mine else "Whoever manages the group adds you, if you're to approve change sets.")
        return
    if not write:
        step(rows, "approver", "TODO", f"{name} has no direct member who can approve yet", "Run with mode install (or upgrade): it adds you.")
        return
    try:
        client.api_client.do("PATCH", f"{ACCOUNT_GROUPS}/{gid}", body={
            "schemas": [PATCH_OP], "Operations": [{"op": "add", "value": {"members": [{"value": str(me.id)}]}}]})
        members = group_members(client, gid)
    except PermissionDenied:
        step(rows, "approver", "FIX", f"you can't change {name}'s members", "Whoever manages it (its creator, a holder of Manage on it, "
             "or an account admin) adds you as a member.")
        return
    except DatabricksError as error:  # its class only, as in the lookup
        step(rows, "approver", "FIX", f"the account groups API answered {type(error).__name__} when adding you to {name}",
             "Run it again; if it persists, whoever manages the group adds you.")
        return
    if not any(str(m.get("value")) == str(me.id) for m in members):
        raise Stop(f"you were added to {name}, and its members don't show you: run it again")
    step(rows, "approver", "DONE", f"added you to {name}: you can approve this environment's change sets")


def reviewers_group(client, me, account: str, env: str, write: bool, adopt: set[str], record: dict, save, rows: list) -> None:
    """Release Y: the dedicated account group cap-reviewers-<workspace_id>-<env>, whose direct members perform blind human
    faithfulness reviews in cap-admin /review. Created empty on install/upgrade: bootstrap NEVER auto-adds the running admin
    (an admin holds catalog/eval/secret rights and would break blinding), and an empty group is an INFO row that never blocks
    install or upgrade. Terraform grants it USE_CATALOG (via cap-deploy catalog_access), USE_SCHEMA on cap_evals, and
    SELECT+MODIFY on cap_evals.faithfulness_answers (cap-faithfulness-sample grants SELECT only on faithfulness_review);
    zero grants on faithfulness_item_meta, harbor_trials, or cap_faithfulness_hmac."""
    name = REVIEWERS.format(workspace_id=client.get_workspace_id(), env=env)
    mine = record.get("reviewers_group")
    made_by_admin = (f"An account admin creates the account group {name} (account console, User management, Groups) with no members, "
                     "and gives you Manage on it, and no one else; then type its ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare.")

    def fix(detail: str, how: str) -> None:
        step(rows, "reviewers group", "FIX", detail, how)

    try:
        listed = (client.api_client.do("GET", ACCOUNT_GROUPS, query={"filter": f'displayName eq "{name}"',
                                                                    "attributes": "id,displayName"}) or {}).get("Resources") or []
        found = [g for g in listed if g.get("displayName") == name]  # SCIM's eq is case-insensitive; the kit's name is exact
        if len(found) != len(listed):
            return fix(f"an account group whose name differs from {name} only in case exists, so {name} can't be made", "An account "
                       "admin renames or deletes it, then run it again.")
        if len(found) > 1:
            return fix(f"{len(found)} account groups are named {name} (IDs {', '.join(str(g.get('id')) for g in found)})",
                       "Delete or rename all but the kit's, then run it again.")
        if found:
            gid = str(found[0].get("id"))
            if mine and str(mine.get("id")) == gid:
                others = [p for p in group_managers(client, account, gid) or [] if p != f"users/{me.user_name}"]
                step(rows, "reviewers group", "ALREADY", f"{name}, ID {gid}" + (f"; also managed by {', '.join(others)}" if others else ""))
            elif mine:
                return fix(f"the record names group {mine.get('id')} as {name}, and the account's {name} is {gid}",
                           "Fix the record or the account, then run it again.")
            elif gid in adopt:
                managers = group_managers(client, account, gid)
                if managers is None or f"users/{me.user_name}" not in managers:
                    return fix(f"{name} (ID {gid}) is an account group you don't manage, so you couldn't manage reviewers in it",
                               "An account admin gives you Manage on it (its Permissions tab), then run it again.")
                others = [p for p in managers if p != f"users/{me.user_name}"]
                members = [str(m.get("value")) for m in group_members(client, gid)]
                if others or members:
                    return fix(f"{name} (ID {gid}) has {len(members)} member(s) and is also managed by "
                               f"{', '.join(others) or 'no one else'}: adopt only an empty group managed solely by you",
                               "An account admin removes the existing members and other managers (or deletes it and makes it again, empty), "
                               "then run it again.")
                if not write:
                    step(rows, "reviewers group", "TODO", f"{name}, ID {gid}", "Run the recovery notebook's mode prepare to adopt it (ops/recovery.py, from the same release).")
                    return
                record["reviewers_group"] = {"name": name, "id": gid, "made": "adopted"}
                save()
                step(rows, "reviewers group", "ADOPTED", f"{name}, ID {gid}, as you typed in the recovery notebook's adopt widget")
            else:
                return fix(f"an account group named {name} exists that this install's record doesn't name (ID {gid}): someone else's, "
                           "or one a lost answer left behind", "If it's this install's, made empty by an account admin or by an "
                           "earlier prepare, type that ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare; if not, have it renamed.")
        elif mine:
            return fix(f"the record names group {mine.get('id')} as {name}, and no account group of that name exists: it was deleted "
                       "or renamed", "Remove reviewers_group from the record to create a new one, then run it again.")
        elif not write:
            step(rows, "reviewers group", "TODO", f"{name} doesn't exist yet", "Run with mode install (or upgrade): it creates it.")
            return
        else:
            try:
                made = client.api_client.do("POST", ACCOUNT_GROUPS, body={"schemas": [GROUP_SCHEMA], "displayName": name}) or {}
            except PermissionDenied:
                return fix(f"this account doesn't let workspace admins create account groups, so {name} wasn't made", made_by_admin)
            gid = str(made.get("id") or "")
            if not gid:
                return fix(f"the account group {name} was created and its ID wasn't returned",
                           "Find it in the account console, type its ID in the recovery notebook's adopt widget (ops/recovery.py) and run its prepare.")
            record["reviewers_group"] = {"name": name, "id": gid, "made": "created"}
            save()
            step(rows, "reviewers group", "DONE", f"created {name}, ID {gid} (empty; admin not added to preserve blinding)")
        people = [m for m in group_members(client, gid) if str(m.get("$ref") or "").startswith("Users/")]
    except PermissionDenied:
        return fix(f"you can't read or make account groups through this workspace, so {name} isn't known", "Blind review needs it: "
                   "ask an account admin whether workspace admins may use the account groups API here.")
    except DatabricksError as error:  # its class only: an SDK error's text can carry a response body
        return fix(f"the account groups API answered {type(error).__name__} for {name}", "Run it again; if it persists, an "
                   "account admin checks the group.")
    if people:
        step(rows, "reviewers", "INFO", f"{name} has {len(people)} direct member(s) who can review blind samples")
    else:
        step(rows, "reviewers", "INFO", f"{name} has no members yet (admin not added so reviews stay blind)",
             "Add non-admin reviewers (no eval_readers, no secret owner) in the account console when you're ready for blind review.")


def run_as_rule(client, account: str, ci: dict, admin: str, write: bool, rows: list) -> None:
    """The admin's servicePrincipal.user on cap-ci, so the admin can submit a run as cap-ci: in 4a, the admin's run_as is the approval
    (plan, "PR-2 splits"), until PR-2b's approvals table. The principal is users/<email>, as dev's Terraform applies it on cap-eval's
    rule set (infra/terraform/workspace/main.tf, eval_job_deployers). No Terraform manages cap-ci's."""
    sp_role(client, account, ci, "cap-ci", RUN_AS_ROLE, f"users/{admin}", "you", "run as", write, rows)


def eval_manager_rule(client, account: str, ci: dict, eval_sp: dict, write: bool, rows: list) -> None:
    """cap-ci's servicePrincipal.manager on cap-eval: quickstart step 1's "make cap-ci a manager of cap-eval". Terraform's
    databricks_access_control_rule_set.eval (infra/terraform/workspace/main.tf) takes cap-eval's rule set over, and cap-ci can only
    write it as one of its managers. That resource is authoritative: its apply sets the rules to Terraform's (cap-ci as manager and
    user), so the creator's Manager rule this keeps goes then, as on dev. The principal is the form Terraform writes for an SP
    (dev's Terraform-managed rule set holds servicePrincipals/<cap-ci's application ID>, read 2026-11-23). After that apply the set is
    Terraform's, so a refused read or write is a FIX row, not a stop: the rest of the identities step still runs."""
    sp_role(client, account, eval_sp, "cap-eval", MANAGER_ROLE, f"servicePrincipals/{ci['application_id']}", "cap-ci", "manages cap-eval",
            write, rows, denied="After Terraform's apply, cap-eval's rule set is Terraform's (infra/terraform/workspace/main.tf, "
                                "databricks_access_control_rule_set.eval: cap-ci manages it). Before that apply, an account admin or "
                                "a manager of cap-eval makes cap-ci its manager.")


def privileges(client, securable: str, full_name: str, principal: str) -> set[str]:
    """A principal's direct privileges on a securable. The raw permissions API: SDK 0.168.0's Privilege has no READ_SECRET."""
    reply = client.api_client.do("GET", f"/api/2.1/unity-catalog/permissions/{securable}/{full_name}", query={"principal": principal})
    return {p for a in reply.get("privilege_assignments") or [] if a.get("principal") == principal for p in a.get("privileges") or []}


def grant(client, securable: str, full_name: str, principal: str, who: str, wanted: list[str], write: bool, rows: list,
          label: str = "", how: str = "Run with mode install (or upgrade): it grants them.") -> None:
    if full_name.lower() == "system.ai" or full_name.lower().startswith("system.ai."):  # system.ai_gateway is another schema
        raise Stop(f"the kit never grants on system.ai ({full_name}): its model access is the org's own decision")
    missing = [p for p in wanted if p not in privileges(client, securable, full_name, principal)]
    label = label or f"grant {securable}"
    if not missing:
        step(rows, label, "ALREADY", f"{who}: {', '.join(wanted)} on {full_name}")
        return
    if not write:
        step(rows, label, "TODO", f"{who} lacks {', '.join(missing)} on {full_name}", how)
        return
    client.api_client.do("PATCH", f"/api/2.1/unity-catalog/permissions/{securable}/{full_name}",
                         body={"changes": [{"principal": principal, "add": missing}]})
    still = [p for p in missing if p not in privileges(client, securable, full_name, principal)]
    if still:
        raise Stop(f"{who} was granted {', '.join(missing)} on {full_name}, and still lacks {', '.join(still)}: run it again")
    step(rows, label, "DONE", f"{who}: granted {', '.join(missing)} on {full_name}")


def ops_access(client, catalog: str, principals: dict[str, str], write: bool, rows: list) -> None:
    """OPS_ACCESS: the approvers group's and cap-eval's access to cap_ops, one add-only grant per line, each only where the principal
    lacks it (grant reads the principal's direct privileges, adds what's missing and reads them back). principals maps who -> the
    principal Unity Catalog knows it by: the group's name (a group this run verified by its recorded ID) and cap-eval's application ID.
    An object that isn't there yet (check, before prepare made it) is skipped, as its own row says TODO; a principal that isn't there
    yet is one row saying what it waits for. A grant you can't make is a FIX row with the command for whoever can, and the rest go on:
    nothing is ever taken away. USE_CATALOG on the catalog is only read, never granted: cap-deploy's catalog_access adds it for the
    principals Terraform names, so a row says when one lacks it, and nothing waits on it (a first install would wait on itself)."""
    for who in dict.fromkeys(line[0] for line in OPS_ACCESS):
        if who not in principals:
            step(rows, f"grant {who} cap_ops", "TODO", f"the rest of {who}'s access to cap_ops waits for {who}",
                 "Run with mode install (or upgrade): it makes the approvers group and the service principals." if who == "approvers" else
                 "Run with mode install (or upgrade): it makes the service principals.")
    for who, label, securable, name, wanted in OPS_ACCESS:
        if who not in principals:
            continue
        full = f"{catalog}.{SCHEMA}" + (f".{name}" if name else "")
        if name:
            try:
                client.volumes.read(full)
            except NotFound:
                continue
        grant_or_fix(client, securable, full, principals[who], who if who != "approvers" else "the approvers group", wanted, write, rows,
                     label, how=RUN_ONCE)
    for who, principal in principals.items():
        name = "the approvers group" if who == "approvers" else who
        try:
            missing = lacks(client, "catalog", catalog, principal, ["USE_CATALOG"])
        except DatabricksError as error:
            step(rows, f"catalog access {who}", "INFO", f"couldn't read whether {name} has USE_CATALOG on {catalog}: {failed(error)}")
            continue
        if missing:
            step(rows, f"catalog access {who}", "INFO", f"{name} has no USE_CATALOG on {catalog}: cap-deploy adds it, add-only, when it "
                 "installs or applies; this row is informational", f"If your catalog's owner doesn't allow that, a metastore admin or the owner runs: databricks "
                 f"grants update catalog {catalog} --json '{{\"changes\": [{{\"principal\": \"{principal}\", \"add\": [\"USE_CATALOG\"]}}]}}'")
        else:
            step(rows, f"catalog access {who}", "ALREADY", f"{name} has USE_CATALOG on {catalog} (directly, through a group or a parent)")


def trial_secret(client, catalog: str, trial: dict, write: bool, rows: list, token_check, now: datetime) -> dict | None:
    """cap-trial's OAuth secret, minted straight into <catalog>.cap_secrets.cap_trial_oauth: its value is in this function's locals
    and the one create_secret call, never in a row, the output or the result. The SP secret's ID and expiry go in the UC secret's
    comment. A secret already there is kept while it's live: the comment's SP secret ID must be among cap-trial's secrets, more than
    SECRET_WARN_DAYS from expiry; otherwise a FIX row (rotation is a later cell), never a silent skip. If the secret exists, its SP
    secret's ID and expiry (each None when the comment names none of cap-trial's), for secret_expiry; else None."""
    full = f"{catalog}.{SECRETS}.{TRIAL_SECRET}"
    proxy = client.service_principal_secrets_proxy
    try:
        existing = client.secrets_uc.get_secret(full, include_value=False)
    except NotFound:
        existing = None
    if existing is not None:
        named = re.search(r"SP secret id ([0-9A-Za-z-]+)", existing.comment or "")
        live = {s.id: s.expire_time for s in proxy.list(trial["id"])}
        if not named or named[1] not in live:
            step(rows, "secret", "FIX", f"{full} exists, and cap-trial has no SP secret its comment names",
                 "Rotate it: delete the UC secret, then run upgrade, or the recovery notebook's prepare, which mints a new one.")
            return {"secret_id": None, "expire_time": None}
        expires = instant(live[named[1]])
        left = expires - now
        if left <= timedelta(0):
            step(rows, "secret", "FIX", f"{full}: cap-trial's secret expired at {expires:%Y-%m-%d %H:%M}Z",
                 "Rotate it: delete the UC secret, then run upgrade, or the recovery notebook's prepare, which mints a new one.")
        elif left <= timedelta(days=SECRET_WARN_DAYS):
            step(rows, "secret", "FIX", f"{full}: cap-trial's secret expires at {expires:%Y-%m-%d %H:%M}Z, in {left.days} days",
                 "Rotate it before then: delete the UC secret, then run upgrade, or the recovery notebook's prepare, which mints a new one.")
        else:
            step(rows, "secret", "ALREADY", f"{full}, expires {expires:%Y-%m-%d %H:%M}Z")
        return {"secret_id": named[1], "expire_time": f"{expires:%Y-%m-%dT%H:%M:%SZ}"}
    if not write:
        step(rows, "secret", "TODO", f"{full} doesn't exist yet", "Run with mode install (or upgrade): it mints cap-trial's secret into it.")
        return None
    before = {s.id for s in proxy.list(trial["id"])}
    created = None
    try:
        created = proxy.create(service_principal_id=trial["id"], lifetime=f"{SECRET_DAYS * 86400}s")
        token_check(trial["application_id"], created.secret)
        expire = Timestamp()
        expire.FromJsonString(created.expire_time)
        client.secrets_uc.create_secret(Secret(
            name=TRIAL_SECRET, catalog_name=catalog, schema_name=SECRETS, value=created.secret, expire_time=expire,
            comment=f"OAuth M2M client secret of SP cap-trial (application ID {trial['application_id']}); SP secret id {created.id}, "
                    f"expires {created.expire_time}. The eval Job reads it to create trial Sandboxes as cap-trial. Written by the kit's "
                    "bootstrap notebook."))
    except Exception as error:  # whatever went wrong, the create included (it may have minted before failing), no minted SP secret
        # outlives it: every one of cap-trial's secrets that wasn't there before is deleted. Only the error's class is shown, since an
        # SDK error can carry the response body, which holds the value.
        why = str(error) if isinstance(error, Stop) else type(error).__name__
        try:
            new = sorted({s.id for s in proxy.list(trial["id"])} - before)
            for secret_id in new:
                proxy.delete(service_principal_id=trial["id"], secret_id=secret_id)
        except Exception as cleanup:
            raise Stop(f"minting or storing cap-trial's new secret failed ({why}), and deleting what was minted failed too "
                       f"({type(cleanup).__name__}): delete cap-trial's secrets created just now, then run again") from None
        raise Stop(f"minting or storing cap-trial's new secret failed ({why}); {len(new)} minted SP secret(s) deleted again: run it "
                   "again") from None
    step(rows, "secret", "DONE", f"minted cap-trial's secret into {full}, expires {created.expire_time} (its value is shown nowhere)")
    return {"secret_id": created.id, "expire_time": f"{instant(created.expire_time):%Y-%m-%dT%H:%M:%SZ}"}


def faithfulness_hmac_secret(client, catalog: str, write: bool, rows: list) -> bool:
    """Per-environment random 32-byte HMAC key for blind faithfulness sample_key hashing, stored in
    <catalog>.cap_secrets.cap_faithfulness_hmac: its value lives only in this function's locals and the
    one create_secret call, never in a row, stdout, or result. Read by cap-eval only (never cap-admin)."""
    full = f"{catalog}.{SECRETS}.{FAITHFULNESS_HMAC_SECRET}"
    try:
        existing = client.secrets_uc.get_secret(full, include_value=False)
    except NotFound:
        existing = None
    if existing is not None:
        step(rows, "hmac secret", "ALREADY", f"{full}")
        return True
    if not write:
        step(rows, "hmac secret", "TODO", f"{full} doesn't exist yet",
             "Run with mode install (or upgrade): it mints the blind-review HMAC secret into it.")
        return False
    raw_value = secrets.token_hex(32)
    try:
        client.secrets_uc.create_secret(Secret(
            name=FAITHFULNESS_HMAC_SECRET, catalog_name=catalog, schema_name=SECRETS, value=raw_value,
            comment="Per-environment random 32-byte HMAC key for blind faithfulness sample_key hashing "
                    "(evals/harbor/cap_harbor/faithfulness.py). Read by cap-eval only. Written by the kit's bootstrap notebook."))
    except Exception as error:  # never expose response body, which could echo the secret value
        why = str(error) if isinstance(error, Stop) else type(error).__name__
        raise Stop(f"storing the blind-review HMAC secret in {full} failed ({why}): run it again") from None
    step(rows, "hmac secret", "DONE", f"minted blind-review HMAC secret into {full} (its value is shown nowhere)")
    return True


def run_sql(client, warehouse: str, statement: str, params: dict, sleep=time.sleep) -> list:
    """One statement on the admin's warehouse, its values as named parameters, waited for (a stopped warehouse starts first): its
    rows. A failure stops the run with the state and the error's first line (the statement holds no value, only parameter names)."""
    reply = client.statement_execution.execute_statement(
        statement=statement, warehouse_id=warehouse, wait_timeout="50s",
        parameters=[StatementParameterListItem(name=k, value=v, type="STRING") for k, v in params.items()])
    def state_of(reply):
        return reply.status.state.value if reply.status and reply.status.state else None

    for _ in range(30):  # up to 5 more minutes for a warehouse that's still starting
        if state_of(reply) not in ("PENDING", "RUNNING"):
            break
        sleep(10)
        reply = client.statement_execution.get_statement(reply.statement_id)
    state = state_of(reply)
    if state in ("PENDING", "RUNNING"):
        client.statement_execution.cancel_execution(reply.statement_id)
        raise Stop(f"a statement on warehouse {warehouse} was still {state} after 6 min, and is cancelled")
    if state != "SUCCEEDED":
        error = ((reply.status.error.message if reply.status and reply.status.error else None) or "").splitlines()[:1]
        raise Stop(f"a statement on warehouse {warehouse} ended {state}" + (f": {error[0][:300]}" if error else ""))
    return (reply.result.data_array if reply.result else None) or []


def secret_expiry(client, catalog: str, warehouse: str, trial: dict, secret: dict | None, rows: list, sleep=time.sleep) -> None:
    """cap-trial's secret's expiry in <catalog>.cap_obs.secret_expiry, where the command center warns before it runs out (clean room
    4a: nothing recorded the bootstrap's mint). The admin is in secret_recorders, which Terraform grants MODIFY there; cap-ci can't list
    an SP's secrets, which only its manager may. Only prepare and install's end call it (check, reopen and remove run no SQL). The
    table is Terraform's, made at install: until then this only says so. One row per SP secret, from what trial_secret read: the table
    is append-only, so a secret already there is ALREADY. It never stops a run: a failure is a FIX row, and the next prepare tries
    again."""
    full = f"{catalog}.{EXPIRY_TABLE}"
    if not secret or not secret.get("secret_id"):
        return  # no secret, or one its row already says to rotate
    which = f"cap-trial's secret {secret['secret_id']}, expires {secret['expire_time']}"
    table = "`" + catalog.replace("`", "``") + f"`.{EXPIRY_TABLE}"  # IDENTIFIER's string: the catalog quoted, whatever its name
    try:
        if not client.tables.exists(full).table_exists:
            step(rows, "secret expiry", "INFO", f"{full} doesn't exist yet: install records {which} there once Terraform makes it")
            return
        found = run_sql(client, warehouse, "SELECT count(*) FROM IDENTIFIER(:tbl) WHERE secret_id = :secret_id",
                        {"tbl": table, "secret_id": secret["secret_id"]}, sleep)
        if found and int(found[0][0]) > 0:
            step(rows, "secret expiry", "ALREADY", f"{which}, in {full}")
            return
        run_sql(client, warehouse, "INSERT INTO IDENTIFIER(:tbl) (checked_at, principal_name, application_id, secret_id, expire_time) "
                "VALUES (current_timestamp(), 'cap-trial', :application_id, :secret_id, CAST(:expire_time AS TIMESTAMP))",
                {"tbl": table, "application_id": trial["application_id"], "secret_id": secret["secret_id"],
                 "expire_time": secret["expire_time"]}, sleep)
    except Stop as stopped:
        why = str(stopped)
    except DatabricksError as error:  # its class and first line, as main shows one
        why = f"{type(error).__name__}: {(str(error).splitlines() or [''])[0][:300]}"
    except Exception as error:  # anything else (a network error, say): its class only, as main shows one
        why = type(error).__name__
    else:
        step(rows, "secret expiry", "DONE", f"recorded {which}, in {full}, where the command center warns before it runs out")
        return
    step(rows, "secret expiry", "FIX", f"couldn't record {which} in {full} ({why})",
         "Run it again once that's fixed: it records it. The command center can't warn before it runs out until then.")


def identities(client, me, write: bool, catalog: str, env: str, typed_account: str, adopt: set[str], inbox: Path, token_check,
               now: datetime, rows: list, result: dict) -> dict | None:
    """PR-4a-2: the kit's service principals and the access they need before cap-deploy's first run, recorded in
    releases/config/<env>/identities.json, which only the admin writes. It deploys nothing."""
    path = inbox / "config" / env / "identities.json"
    record = read_record(path)
    found, why = workspace_account(client)
    account, source = account_of(found, typed_account, record.get("account_id"), why)
    step(rows, "account", "OK", f"{account}, from {source}")
    record.update(environment=env, account_id=account, account_id_source=source)

    def save() -> None:
        write_record(path, record)

    sps = service_principals(client, write, adopt, record, save, rows)
    result["identities"] = {"account_id": account, "account_id_source": source, "service_principals": sps}
    if len(sps) < len(SERVICE_PRINCIPALS):
        step(rows, "access", "TODO", "the rest waits for the service principals", "Run with mode install (or upgrade).")
        return None
    ci = record["service_principals"]["cap-ci"]  # the record's own entry: in_admins notes in it how the membership came about
    in_admins(client, ci, write, rows, save)
    if write:
        save()  # a found membership is recorded too
    run_as_rule(client, account, ci, me.user_name, write, rows)
    eval_manager_rule(client, account, ci, sps["cap-eval"], write, rows)
    seen = len(rows)
    approvers_group(client, me, account, env, write, adopt, record, save, rows)
    verified = any(r["step"] == "approvers group" and r["result"] in ("ALREADY", "ADOPTED", "DONE") for r in rows[seen:])
    result["identities"]["approvers_group"] = record.get("approvers_group")
    reviewers_group(client, me, account, env, write, adopt, record, save, rows)
    result["identities"]["reviewers_group"] = record.get("reviewers_group")
    grant(client, "catalog", catalog, ci["application_id"], "cap-ci", CI_CATALOG_GRANTS, write, rows)
    if admin_schema(client, catalog, SECRETS, me.user_name, write, rows, "secrets schema"):
        secret = trial_secret(client, catalog, sps["cap-trial"], write, rows, token_check, now)
        result["trial_secret"] = secret
        hmac_ok = faithfulness_hmac_secret(client, catalog, write, rows)
        grant(client, "schema", f"{catalog}.{SECRETS}", sps["cap-eval"]["application_id"], "cap-eval", ["USE_SCHEMA"], write, rows)
        if secret:
            grant(client, "secret", f"{catalog}.{SECRETS}.{TRIAL_SECRET}", sps["cap-eval"]["application_id"], "cap-eval",
                  ["READ_SECRET"], write, rows)
        if hmac_ok:
            grant(client, "secret", f"{catalog}.{SECRETS}.{FAITHFULNESS_HMAC_SECRET}", sps["cap-eval"]["application_id"], "cap-eval",
                  ["READ_SECRET"], write, rows, "grant hmac secret")
    # cap-ci reads the release volume and the change sets, and reads and writes the applied inputs (KIT_VOLUMES). Its catalog-wide
    # USE_SCHEMA reaches cap_ops. Its catalog MANAGE could grant it more, so this is a guard against mistakes, not a boundary;
    # cap-deploy checks the release against the anchor, and the applied inputs against the record's digest, at run time.
    for name, wanted in KIT_VOLUMES.items():
        full = f"{catalog}.{SCHEMA}.{name}"
        try:
            client.volumes.read(full)
        except NotFound:  # check mode before prepare made it: its own row says TODO
            continue
        grant(client, "volume", full, ci["application_id"], "cap-ci", wanted, write, rows,
              "grant volume" if name == VOLUME else f"grant {name} volume")
    group = (record.get("approvers_group") or {}).get("name") if verified else None  # the name is what Unity Catalog takes: never an unverified one
    ops_access(client, catalog, {"cap-eval": sps["cap-eval"]["application_id"], **({"approvers": group} if group else {})}, write, rows)
    if write:
        save()
    return record


def dev_value(kit_yaml: str, key: str) -> str:
    found = re.search(rf'^{key}: "([^"]*)"$', kit_yaml, re.MULTILINE)
    if not found:
        raise Stop(f"the release's config/dev/kit.yaml has no quoted {key}: not a release this notebook can render from")
    return found[1]


def kit_services_only(config: dict) -> tuple[dict, list[str]]:
    """The quickstart's jq step (docs/quickstart.md, step 2): each agent's model list keeps only the kit's three services, and a default
    naming another model goes back to the kit's (coding_fast for Haiku, coding_default otherwise), keeping its catalog.schema. Returns
    the config and every change made, for the admin to confirm."""
    changes = []
    for agent in config.get("enabled_agents") or []:
        if not isinstance(agent, dict):
            continue
        agent.setdefault("config", None)  # jq's `.config |= ...` adds a null config to an agent that has none
        settings = agent["config"]
        if not isinstance(settings, dict):
            continue
        who = agent.get("agent", "an agent")
        models = settings.get("models")
        if isinstance(models, dict) and models.get("model_services"):
            if not isinstance(models["model_services"], list) or not all(isinstance(m, str) for m in models["model_services"]):
                raise Stop(f"the release's dev config gives {who} a model_services that isn't a list of names")
            kept = [m for m in models["model_services"] if KIT_SERVICES.search(m)]
            changes += [f"{who} no longer lists {m}" for m in models["model_services"] if m not in kept]
            models["model_services"] = kept
        defaults = settings.get("default_models")
        if isinstance(defaults, dict):
            for key, value in defaults.items():
                if not isinstance(value, str):
                    raise Stop(f"the release's dev config gives {who} a {key} that isn't a model name")
                if not KIT_SERVICES.search(value):
                    defaults[key] = re.sub(r"[^.]+$", "", value) + ("coding_fast" if key == "default_haiku_model" else "coding_default")
                    changes.append(f"{who}'s {key}: {value} -> {defaults[key]}")
    return config, changes


def kit_yaml(v: dict) -> str:
    """The quickstart's kit.yaml heredoc (docs/quickstart.md, step 2), line for line. trace_table is left out when it isn't known: an
    empty value would plan (kit.tf coalesces it to a placeholder) and fail only at apply, while a missing key fails the plan, naming it."""
    for key, value in v.items():
        if any(c in '"\\' or ord(c) < 0x20 or ord(c) == 0x7f for c in str(value)):
            raise Stop(f"{key} {value!r}: a quote, a backslash or a control character can't go in kit.yaml")
    trace = f'  trace_table: "{v["trace_table"]}"\n' if v["trace_table"] else ""
    return (f'catalog: "{v["catalog"]}"\nworkspace_host: "{v["host"]}"\nworkspace_id: "{v["workspace_id"]}"\n'
            f'account_id: "{v["account_id"]}"\nwarehouse_id: "{v["warehouse_id"]}"\nkit_folder: "{v["kit_folder"]}"\n'
            f'ci_client_id: "{v["ci"]}"\nprobe_client_id: "{v["probe"]}"\neval_client_id: "{v["eval"]}"\ntrial_client_id: "{v["trial"]}"\n'
            f'bundles:\n  admin:\n    admin_user: "{v["admin"]}"\n  telemetry:\n    alert_email: "{v["admin"]}"\n'
            f'  evals:\n    alert_email: "{v["admin"]}"\n    integrity_reviewers: "{v["admin"]}"\n    session_reviewers: "{v["admin"]}"\n'
            f'terraform:\n  eval_job_deployers: []\n  obs_readers: ["{v["admin"]}"]\n  eval_readers: ["{v["admin"]}"]\n'
            f'  model_service_users: ["{v["developers"]}"]\n{trace}  secret_recorders: ["{v["admin"]}"]\n  admin_app_name: "cap-admin"\n')


def render_inputs(kit: Path, v: dict) -> tuple[dict[str, bytes], list[str]]:
    """The environment's four inputs, from the verified release's config/dev/ by the quickstart's step 2: dev's catalog and host
    swapped for this workspace's (its perl), the kit's three services only (its jq), an empty kill switch, dev's client pins, and a
    kit.yaml of this environment's values (its heredoc)."""
    dev = kit / "config" / "dev"
    dev_yaml = (dev / "kit.yaml").read_text()
    dev_catalog, dev_host = dev_value(dev_yaml, "catalog"), dev_value(dev_yaml, "workspace_host")

    def swap(text: str) -> str:
        return text.replace(dev_catalog, v["catalog"]).replace(dev_host, v["host"])

    config, changes = kit_services_only(json.loads(swap((dev / "coding-agent-config.json").read_text())))
    return {"kit.yaml": kit_yaml(v).encode(),
            "coding-agent-config.json": (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode(),
            "kill-switch.json": KILL_SWITCH,
            "client.json": swap((dev / "client.json").read_text()).encode()}, changes


def traced_table(client, workspace_id: str) -> tuple[str | None, str]:
    """The table the workspace's tracing config writes to, or why there's none. Shown only: it may be another team's (on a shared
    metastore it can name a shared catalog), and the kit's views would copy its prompts and replies into kit views others read."""
    try:
        c = client.api_client.do("GET", f"/api/ai-gateway/v2/tracing-config/workspace/{workspace_id}")
    except Exception as error:  # an unreadable config only means nothing is suggested; the row names the error's class
        return None, f"the tracing config couldn't be read ({type(error).__name__})"
    if not isinstance(c, dict) or not c.get("enabled"):
        return None, "tracing isn't on"
    return f"{c.get('catalog_name')}.{c.get('schema_name')}.{c.get('table_name_prefix')}_otel_spans", ""


def developer_pages(kit: Path, host: str, catalog: str, env: str) -> dict:
    """What the admin sends developers (clean room 4a: workspace mode made no developer page): the release's docs/developers.md with
    quickstart step 8's three values filled in, as its sed does (<workspace URL>, <catalog>, <env>), and docs/developer-machine.md,
    which has none. Rendered while the release is checked; install writes them once the installer they point at is published."""
    page = (kit / "docs" / "developers.md").read_text()
    page = page.replace("<workspace URL>", host).replace("<catalog>", catalog).replace("<env>", env)
    return {"host": host, "pages": {f"developers-{env}.md": page,
                                     f"developer-machine-{env}.md": (kit / "docs" / "developer-machine.md").read_text()}}


def write_developer_pages(inbox: Path, rendered: dict, catalog: str, rows: list) -> None:
    """install's last row: the pages in releases/developers/ (not config/<env>/, which cap-deploy takes as its inputs and nothing else),
    one pair per environment, rewritten each install, so they're this release's. Developers can't read the volume: the admin downloads
    and sends them. A failed write is a FIX row: the install itself finished."""
    folder = inbox / "developers"
    try:
        folder.mkdir(exist_ok=True)
        for name, text in rendered["pages"].items():
            (folder / name).write_text(text)
    except OSError as error:
        step(rows, "developer page", "FIX", f"couldn't write the developer pages to {folder} ({type(error).__name__}: {error})",
             "Run install again once that's fixed: it writes them.")
        return
    page, machine = sorted(rendered["pages"], key=lambda name: not name.startswith("developers-"))
    step(rows, "developer page", "INFO", f"send developers {folder / page} and {folder / machine} (download them from the volume): "
         "they install Claude Code and Codex from this environment",
         f"Their two commands: databricks auth login --host {rendered['host']} --profile coding-agents, then the installer from "
         f"/Volumes/{catalog}/{CLIENTS_INSTALLER}, as the page says.")


def typed_warehouse(client, widgets: dict) -> str:
    """The SQL warehouse typed in its widget (never defaulted), and one this admin can use. prepare checks it before its first write
    past the volume (clean room 4a: a missing one stopped the run only after the SPs, grants and secret were made), and the inputs
    step again."""
    warehouse = widgets["warehouse"]
    if not warehouse:
        seen = ", ".join(f"{w.name} ({w.id})" for w in client.warehouses.list()) or "none you can see"
        raise Stop(f"type the SQL warehouse the kit's views and alerts use in the warehouse widget (yours: {seen})")
    try:
        client.warehouses.get(warehouse)
    except DatabricksError:
        raise Stop(f"there's no SQL warehouse {warehouse!r} you can use: type one in the warehouse widget") from None
    return warehouse


def env_inputs(client, me, write: bool, catalog: str, env: str, record: dict, widgets: dict, kit: Path, inbox: Path, rows: list,
               result: dict, waiting: list[str], word: str) -> None:
    """PR-4a-3: releases/config/<env>/, the four files cap-deploy's --config takes. A file already there is never overwritten: one
    with the render's bytes is ALREADY, one the admin edited is KEPT. Before the coding-agent config is first written, the run stops
    on every change the render makes to dev's (a model dropped, a default remapped), with the client pins it keeps, until confirm
    holds this run's word (confirm_word; a yes counts for nothing). So does a first kit.yaml naming a trace table outside the kit's
    catalog, even when cap-ci can already read it. That one stop also lists what else waits for the word (step1_access's grants),
    before any input is written."""
    sps = record["service_principals"]
    warehouse = typed_warehouse(client, widgets)
    result["warehouse"] = warehouse
    trace = widgets["trace_table"]
    workspace_id = str(client.get_workspace_id())
    host = client.config.host.rstrip("/")
    v = {"catalog": catalog, "host": host if host.startswith("https://") else f"https://{host}", "workspace_id": workspace_id,
         "account_id": record["account_id"], "warehouse_id": warehouse, "kit_folder": f"/Workspace/Users/{sps['cap-ci']['application_id']}",
         "ci": sps["cap-ci"]["application_id"], "probe": sps["cap-probe"]["application_id"], "eval": sps["cap-eval"]["application_id"],
         "trial": sps["cap-trial"]["application_id"], "admin": me.user_name, "developers": widgets["developers"] or me.user_name,
         "trace_table": trace}
    files, changes = render_inputs(kit, v)
    detected, why = (None, "") if trace == TRACE_UNAVAILABLE else traced_table(client, workspace_id)
    if trace == TRACE_UNAVAILABLE:
        step(rows, "trace table", "INFO", TRACE_NOTICE)
    elif trace:
        step(rows, "trace table", "OK", trace + ("" if trace == detected else f" (tracing writes to {detected or why})"))
    else:
        step(rows, "trace table", "FIX", "none typed, so kit.yaml leaves terraform.trace_table out"
             + (f"; tracing writes to {detected}" if detected else f"; {why}"),
             "Terraform needs it before PR-2a-3b's apply: type the trace table the kit's views should read (yours, not another "
             "team's: they copy its prompts and replies into kit views), then delete kit.yaml here to re-render it.")
    pins = json.loads(files["client.json"])
    step(rows, "client pins", "INFO", "client.json keeps dev's pins, which this environment's developers will run: "
         + ", ".join(f"{k} {json.dumps(x, sort_keys=True)}" for k, x in pins.items()))
    folder = inbox / "config" / env
    stored = {n: (folder / n).read_bytes() for n in INPUT_FILES if (folder / n).is_file()}
    pending = list(waiting)  # what the word must accept, listed in one stop before any input is written
    typed = widgets["confirm"]
    if changes and "coding-agent-config.json" not in stored:
        listed = "; ".join(changes)
        if not write:
            step(rows, "config changes", "INFO", f"prepare will ask you to confirm: {listed}. To accept it, type `{word}` in confirm")
        elif typed == word:
            step(rows, "config changes", "OK", f"confirmed by `{word}`: {listed}")
        else:
            pending.insert(0, f"this environment's coding-agent config differs from dev's: {listed}. client.json keeps dev's pins (above)")
    if trace and trace != TRACE_UNAVAILABLE and trace.split(".")[0] != catalog and "kit.yaml" not in stored and not waiting:
        said = (f"kit.yaml would name the trace table {trace}, which is outside the kit's catalog: the kit's views copy its prompts and "
                "replies (this workspace's requests only) into kit views others read")
        if not write:
            step(rows, "trace table outside", "INFO", f"prepare will ask you to confirm: {said}. To accept it, type `{word}` in confirm")
        elif typed == word:
            step(rows, "trace table outside", "OK", f"confirmed by `{word}`: {said}")
        else:
            pending.append(said)
    if pending:
        if typed:
            step(rows, "confirm", "TODO", f"confirm holds `{typed}`, which isn't this run's word"
                 + (": a yes counts for nothing, since it may be left from an earlier run" if typed == "yes" else ""))
        raise Stop(". Also, ".join(pending) + f". If that's what you want, type `{word}` in confirm and run it again")
    for name in INPUT_FILES:
        path, data = folder / name, files[name]
        if name in stored:
            if stored[name] == data:
                step(rows, f"input {name}", "ALREADY", str(path))
            else:
                step(rows, f"input {name}", "KEPT", f"{path} isn't what this notebook renders: it was edited, or a widget "
                     "changed since it was written, and stays as it is",
                     "Only an approved config change set changes trace_table on an installed kit."
                     if name == "kit.yaml" and trace == TRACE_UNAVAILABLE else "To re-render it, delete it and run it again.")
        elif not write:
            step(rows, f"input {name}", "TODO", f"{path} doesn't exist yet", "Run with mode install (or upgrade): it renders it.")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            if path.read_bytes() != data:
                raise Stop(f"{path} reads back differently from what was written: run it again")
            step(rows, f"input {name}", "DONE", str(path))
    # What cap-deploy will read: a kept file's own bytes, not the render's.
    result["inputs"] = {"folder": str(folder), "sha256": {n: sha256(stored.get(n, files[n])) for n in INPUT_FILES}}


def preflight_table(kit: Path) -> dict[int, tuple[str, str]]:
    """docs/prerequisites.md's pre-flight table, from the verified release: each check's good answer and what to do otherwise. The
    notebook decides each answer in code; the words the admin reads come from the doc, so there's one source for them. A table whose
    checks aren't the ones this notebook makes stops the run: the notebook and the doc come from the same release."""
    text = (kit / "docs/prerequisites.md").read_text().split("## Pre-flight checks", 1)[-1].split("\n## ", 1)[0]
    rows = {int(n): (good.strip(), fix.strip()) for n, good, fix in re.findall(r"^\| (\d+) \| (.*?) \| (.*?) \|$", text, re.MULTILINE)}
    if sorted(rows) != list(CHECKS):
        raise Stop(f"the release's pre-flight table has checks {sorted(rows)}, and this notebook makes {CHECKS[0]} to {CHECKS[-1]}: "
                   "not a release this notebook can check")
    return rows


def failed(error: DatabricksError) -> str:
    return f"{type(error).__name__}: {(str(error).splitlines() or [''])[0][:200]}"


def effective(client, securable: str, full_name: str, principal: str) -> set[str]:
    """A principal's privileges on a securable, its groups' and the securable's parents' included: asked about cap-ci, the API answers
    with account users' grants too (harness-deployment-v4, 2026-11-23)."""
    reply = client.api_client.do("GET", f"/api/2.1/unity-catalog/effective-permissions/{securable}/{full_name}",
                                 query={"principal": principal})
    return {p.get("privilege") for a in reply.get("privilege_assignments") or [] for p in a.get("privileges") or []}


def lacks(client, securable: str, full_name: str, principal: str, wanted: list[str]) -> list[str]:
    have = effective(client, securable, full_name, principal)
    return [] if "ALL_PRIVILEGES" in have else [p for p in wanted if p not in have]


def kit_folder_of(inbox: Path, env: str, ci_app: str) -> str:
    """The environment's kit folder: the stored kit.yaml's line (this notebook renders every string quoted), or cap-ci's home, which is
    what it renders, when there's no stored kit.yaml yet."""
    kit = inbox / "config" / env / "kit.yaml"
    found = re.search(r'^kit_folder: "([^"]+)"$', kit.read_text(encoding="utf-8"), re.M) if kit.is_file() else None
    return found[1] if found else f"/Workspace/Users/{ci_app}"


WAREHOUSE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")


def kit_widgets(text: str, catalog: str) -> tuple[dict[str, str], str]:
    """The warehouse and trace table a kit.yaml names, read by this notebook's own render rules (every string quoted, the trace table
    under terraform: and left out when none was typed) and only from a file for this catalog. Returns them and, when the file can't be
    trusted, why: a catalog that isn't this one's, or a value that isn't a warehouse ID, table name or explicit opt-out, gives nothing for it (the
    widget decides then, as before). Single-quoted or otherwise odd YAML is valid for Terraform and not read here."""
    named = re.search(r'^catalog: "([^"]*)"$', text, re.MULTILINE)
    if not named or named[1] != catalog:
        return {}, f"names {'catalog ' + named[1] if named else 'no catalog this notebook can read'}, not {catalog}"
    found: dict[str, str] = {}
    warehouse = re.search(r'^warehouse_id: "([^"]*)"$', text, re.MULTILINE)
    if warehouse and WAREHOUSE_ID.fullmatch(warehouse[1]):
        found["warehouse"] = warehouse[1]
    block = re.search(r"^terraform:\n((?:  .*\n?)*)", text, re.MULTILINE)
    trace = re.search(r'^  trace_table: "([^"]*)"$', block[1], re.MULTILINE) if block else None
    if trace and (trace[1] == TRACE_UNAVAILABLE or TABLE.fullmatch(trace[1])):
        found["trace_table"] = trace[1]
    return found, ""


def stored_inputs(client, volumes: Path, catalog: str, env: str) -> tuple[dict[str, str], str, str]:
    """What the environment's live kit.yaml says of the warehouse and trace table, so a re-run needs neither retyped, and where it
    came from: (the values, the file's name for a row, what's wrong with it). Once the install record names an inputs digest the live
    file is the applied one (cap_ops/inputs/<env>/<digest>/config/<env>/kit.yaml), which a config change set may have edited; before
    that it's version 0's (releases/config/<env>/kit.yaml). A file that's there and can't be read or trusted gives nothing and a
    reason; one that isn't there yet gives nothing and no reason."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    version0 = inbox / "config" / env / "kit.yaml"
    where, source = version0, "the stored kit.yaml"
    try:
        ci = (read_record(inbox / "config" / env / "identities.json").get("service_principals") or {}).get("cap-ci") or {}
        if ci.get("application_id"):
            record, _ = install_of(client, f"{kit_folder_of(inbox, env, ci['application_id']).rstrip('/')}/{INSTALL_RECORD}", env)
            digest = (record or {}).get(INPUTS_DIGEST)
            if isinstance(digest, str) and SHA256.fullmatch(digest):
                where, source = volumes / catalog / SCHEMA / INPUTS_VOLUME / env / digest / "config" / env / "kit.yaml", "the applied kit.yaml"
    except (Stop, OSError, ValueError):
        pass  # no record to read: version 0's file, if any
    try:
        text = where.read_text(encoding="utf-8") if where.is_file() else None
    except (OSError, ValueError):
        text = None
    if text is None:
        return {}, source, "" if where == version0 and not version0.exists() else f"{source} can't be read"
    found, why = kit_widgets(text, catalog)
    return found, source, f"{source} {why}" if why else ""


def install_of(client, path: str, env: str) -> tuple[dict | None, str]:
    """This environment's install record, read as you, or None and why not (an error's class only)."""
    try:
        content = client.workspace.export(path, format=ExportFormat.AUTO).content
    except NotFound:
        return None, f"{NO_RECORD} {path}"
    except DatabricksError as error:
        return None, f"{path} can't be read ({type(error).__name__})"
    try:
        record = json.loads(base64.b64decode(content or "", validate=True).decode("utf-8"))
    except ValueError:
        return None, f"{path} isn't an install record"
    if not isinstance(record, dict) or not isinstance(record.get("release"), str) or record.get("status") not in ("started", "finished"):
        return None, f"{path} isn't an install record"
    if record.get("environment") != env:
        return None, f"{path} is environment {record.get('environment')}'s install record, not {env}'s"
    return record, ""


def preflight(client, me, catalog: str, trace: str, ci_app: str | None, table: dict, rows: list, result: dict, env: str = "",
              record_at: str | None = None) -> None:
    """docs/prerequisites.md's pre-flight checks, read only: one row per line its block prints (a loop's line once per item), each
    judged as the block's jq judges it. Each check that isn't good shows the doc's own words for it, once. Where they differ from the
    block, and the doc's table says so: check 3 doesn't count this notebook's own cap_ops and cap_secrets, which must exist before the
    release can be uploaded, nor, on a re-run, bundles/core's schemas when cap-ci owns them and this environment's install record (at
    record_at) exists; and checks 8 and 14 read cap-ci's own access once the record names it (account users' before then, as
    the block does), so a grant made to cap-ci shows; and check 6 reads a published config as this install's once this
    environment's record says its install finished. Checks 8, 14 and 15 ask for SELECT, as the block does; step1_access grants
    quickstart step 1's fuller list."""
    found: dict[int, str] = {}

    def row(n: int, outcome: str, detail: str, *, show_fix: bool = True) -> None:
        explain = show_fix and outcome != "OK" and found.get(n, "OK") == "OK"  # the doc's words once per check
        step(rows, f"pre-flight {n}", outcome, detail, f"{table[n][1]} (Good: {table[n][0]}.)" if explain else "")
        found[n] = max(found.get(n, "OK"), outcome, key=["OK", "INFO", "FIX"].index)

    def answer(n: int, what: str, ask, good=lambda a: True, otherwise="FIX", note: str = "") -> None:
        """One line of the doc's block: what ask() answers, OK when good, else otherwise. A refused call is FIX, naming the error."""
        try:
            a = ask()
        except DatabricksError as error:
            row(n, "FIX", f"{what}: {failed(error)}")
            return
        row(n, "OK" if good(a) else otherwise, f"{what}: {json.dumps(a) if isinstance(a, (bool, list, dict)) else a}{note}")

    who = "cap-ci" if ci_app else "account users"
    reader = ci_app or "account users"
    row(1, "OK", f"{me.user_name} is a workspace admin")

    titles: dict = {}
    phases: dict = {}
    try:
        for m in client.workspace_settings_v2.list_workspace_settings_metadata():
            if m.name in PREVIEWS:
                titles[m.name] = m.display_name
                phases[m.name] = str(getattr(getattr(m, "preview_phase", None), "value", getattr(m, "preview_phase", None)) or "")
            if len(titles) == len(PREVIEWS):
                break  # the rest of the pages aren't needed
    except DatabricksError:
        pass  # the keys are shown instead
    for key in PREVIEWS:
        what = f"preview '{titles.get(key) or key}' ({key}) on"
        try:
            setting = client.workspace_settings_v2.get_public_workspace_setting(key)
        except DatabricksError as error:
            row(2, "FIX", f"{what}: {failed(error)}")
            continue
        on = bool(setting.effective_boolean_val and setting.effective_boolean_val.value)
        explicit = getattr(setting, "boolean_val", None)
        # A Beta preview that's on only because nothing says otherwise has no value of its own to hold: a change of default under it
        # turns it off with no setting changed in this workspace. That's an INFO, never a stop: the preview is on. Turning it on in
        # the Previews page gives it a value.
        by_default = on and explicit is None and phases.get(key, "").upper() == "BETA"
        row(2, "INFO" if by_default else "OK" if on else "FIX",
            f"{what}: {json.dumps(on)}" + (", by default only (no value set in this workspace), so an account change can switch it off "
                                           "mid-deploy; set it explicitly on the Previews page" if by_default else ""))

    def catalog_storage():
        c = client.catalogs.get(catalog)
        return {"owner": c.owner, "storage_root": c.storage_root, "storage_location": c.storage_location}
    answer(3, f"catalog {catalog}", catalog_storage, lambda c: bool(c["storage_root"] or c["storage_location"]))
    installed, note = [], ""  # a re-run: bundles/core's schemas that cap-ci owns, left out when this environment's install record exists
    if ci_app and record_at:
        try:
            ci_owned = sorted(s.name for s in client.schemas.list(catalog_name=catalog) if s.name in KIT_SCHEMAS and s.owner == ci_app)
        except DatabricksError:
            ci_owned = []  # the lines below name the error
        if ci_owned:
            record, why = install_of(client, record_at, env)
            if record:
                installed = ci_owned
                note = (f" (left out as this install's, cap-ci's: {', '.join(ci_owned)}; its record {record_at}: release "
                        f"{record['release'][:12]}, {record['status']})")
            else:
                note = f" (cap-ci's {', '.join(ci_owned)} counted: {why})"

    def schemas():  # besides this notebook's own: cap_ops and cap_secrets, yours (admin_schema stops on anyone else's)
        return sorted(s.name for s in client.schemas.list(catalog_name=catalog)
                      if not (s.name in (SCHEMA, SECRETS) and s.owner == me.user_name) and not (s.name in installed and s.owner == ci_app))
    answer(3, "schemas besides information_schema, default and the bootstrap's own",
           lambda: [n for n in schemas() if n not in ("information_schema", "default")], lambda s: not s, note=note)
    detected = None if trace == TRACE_UNAVAILABLE else traced_table(client, str(client.get_workspace_id()))[0]
    spans = [t[: -len("spans")] for t in (detected, trace) if t and t.endswith("_otel_spans")]

    def default_tables():
        try:
            names = [t.full_name for t in client.tables.list(catalog_name=catalog, schema_name="default")]
        except NotFound:
            return 0  # no default schema: nothing in it
        return sum(1 for n in names if not any(n.startswith(p) for p in spans))
    answer(3, "tables in default other than the trace table (0 expected)", default_tables, lambda n: n == 0)
    answer(3, "cap_* schemas besides the bootstrap's own (0 expected)", lambda: sum(1 for n in schemas() if n.startswith("cap_")),
           lambda n: n == 0, note=note)

    for m in MODELS:
        try:
            client.registered_models.get(f"system.ai.databricks-{m}")
            row(4, "OK", f"{m}: ok")
        except DatabricksError as error:
            row(4, "FIX", f"{m}: MISSING ({type(error).__name__})")
    answer(5, "account users may call system.ai models directly",
           lambda: not lacks(client, "schema", "system.ai", "account users", ["EXECUTE"]), lambda a: False, "INFO")  # read, never granted

    answer(6, "Unity Gateway API answers", lambda: sum(1 for _ in client.ai_gateway.list_model_services(
        parent=f"schemas/{catalog}.information_schema")))
    def published_config():
        """The block's answer, except after this environment's finished install (clean room 4a: "save it first" misled there). A
        finished install's final plan had no changes, so the kit's config was the published one then. terraform_apply_started_at
        alone isn't enough: it's written before the apply, and a failed one leaves someone else's config imported but not replaced.
        Anyone may have published another since, which the record can't show: the line says so."""
        if not (client.api_client.do("GET", "/api/ai-gateway/v2/coding-agent-configs") or {}).get("coding_agent_configs"):
            return "none published"
        record, why = install_of(client, record_at, env) if ci_app and record_at else (None, "")
        if record and not cap_deploys_record(record):
            why = f"{record_at} isn't a record cap-deploy reads"
        elif record and record["status"] == "finished":
            return f"{OWN_CONFIG} (its record {record_at}: release {record['release'][:12]}, finished {record['finished_at']})"
        elif record:
            why = f"its record {record_at}: release {record['release'][:12]}, {record['status']}, not a finished install"
        return "published: step 4 replaces it" + (f" ({why})" if why and not why.startswith(NO_RECORD) else "")
    answer(6, "coding-agent config", published_config, lambda a: a == "none published" or a.startswith(OWN_CONFIG), "INFO")
    answer(7, "Lakebase projects", lambda: [p.name for p in client.postgres.list_projects()])
    for s in SYSTEM_SCHEMAS:
        answer(8, f"{s} readable by {who}", lambda s=s: not lacks(client, "schema", s, reader, ["SELECT"]), bool)
    answer(9, "IP access lists", lambda: [{"name": a.label, "type": a.list_type.value if a.list_type else None, "enabled": a.enabled}
                                         for a in client.ip_access_lists.list()],
           lambda lists: not any(a["enabled"] and a["type"] == "ALLOW" for a in lists), "INFO")

    def sandboxes():
        next(iter(client.sandbox.list_sandboxes(page_size=1)), None)  # one page: the call answering is the check
        return "yes"
    answer(10, "Sandboxes answer", sandboxes)
    answer(11, f"users named {me.user_name}", lambda: sum(1 for _ in client.users.list(filter=f'userName eq "{me.user_name}"')),
           lambda n: n == 1)
    answer(12, "Genie MCP server", lambda: client.ai_gateway.get_mcp_service("mcp-services/system.ai.genie_one_mcp").name)
    answer(13, "SQL alerts", lambda: sum(1 for _ in client.alerts_v2.list_alerts()))
    answer(13, "Genie spaces", lambda: len(client.genie.list_spaces().spaces or []))

    if trace == TRACE_UNAVAILABLE:
        row(14, "INFO", TRACE_NOTICE, show_fix=False)
    elif not trace:
        row(14, "FIX", "trace table: none typed in trace_table" + (f" (tracing writes to {detected})" if detected else ""))
    else:
        trace_catalog = trace.split(".")[0]
        row(14, "OK", f"trace table: {trace}, as typed")
        answer(14, "table found", lambda: client.tables.get(trace).full_name)
        answer(14, f"{who} reads it", lambda: not lacks(client, "table", trace, reader, ["SELECT"]), bool)
        answer(14, f"cap_* schemas in its catalog {trace_catalog}", lambda: sum(
            1 for s in client.schemas.list(catalog_name=trace_catalog) if s.name.startswith("cap_")),
            lambda n: n == 0 or trace_catalog == catalog)
    answer(15, "apps", lambda: sum(1 for _ in client.apps.list()))
    answer(15, f"{me.user_name} reads system.lakeflow", lambda: not lacks(client, "schema", "system.lakeflow", me.user_name, ["SELECT"]),
           bool)

    try:
        owner = client.metastores.summary().owner
        holds = owner in (me.user_name, "account users") or any(g.display == owner for g in me.groups or [])
        row(16, "OK" if holds else "INFO", f"metastore owner {owner}; you hold it: {json.dumps(holds)}")
    except DatabricksError as error:
        row(16, "FIX", f"metastore: {failed(error)}")
    result["preflight"] = {str(n): found.get(n, "OK") for n in CHECKS}


def grant_or_fix(client, securable: str, full_name: str, principal: str, who: str, wanted: list[str], write: bool, rows: list,
                 label: str, how: str = "Run with mode install (or upgrade): it grants them.") -> None:
    """A grant quickstart step 1 has a metastore admin make. Made here when the admin may, read back as every grant is; one the admin
    can't make is a FIX row with the exact grant for whoever can, never a stop."""
    try:
        grant(client, securable, full_name, principal, who, wanted, write, rows, label, how)
    except PermissionDenied:
        step(rows, label, "FIX", f"you can't grant {who} {', '.join(wanted)} on {full_name}",
             f"A metastore admin or its owner runs: databricks grants update {securable} {full_name} --json "
             f"'{{\"changes\": [{{\"principal\": \"{principal}\", \"add\": {json.dumps(wanted)}}}]}}'")


def confirm_word(anchor: str, env: str, catalog: str, trace: str) -> str:
    """The word confirm takes in prepare. It names what it accepts, so neither a yes nor a word left in the widget from an earlier run
    accepts what no stop showed: the release decides the render's changes, env where they go, and a trace table outside the kit's
    catalog is named, since cap-ci's grants on it copy its prompts and replies into kit views. Widgets only, so it holds across runs."""
    return f"accept {anchor[:12]} for {env}" + (f" and {trace}" if trace and trace != TRACE_UNAVAILABLE and trace.split(".")[0] != catalog else "")


def step1_access(client, me, write: bool, catalog: str, ci_app: str, trace: str, confirm: str, word: str, rows: list) -> list[str]:
    """Quickstart step 1's grants that a metastore admin makes (and step 6's for the admin), each only where it's needed: what the
    principal already has, through its groups or a parent, isn't granted again (pre-flight checks 8, 14 and 15).
    - cap-ci: USE_SCHEMA and SELECT on system.ai_gateway and system.billing, which the kit's T0 views read. A grant there is
      metastore-wide: cap-ci reads every workspace's rows in them, not only this one's.
    - cap-ci: SELECT on the typed trace table, with USE_CATALOG and USE_SCHEMA on its catalog and schema. The table is never
      auto-filled. On a table in another catalog, a grant waits for confirm's word (confirm_word): the kit's views copy its prompts and replies into kit
      views (only this workspace's requests: agent_turns joins every span to cap_obs.gateway_requests, which keeps this workspace's).
    - the admin: USE_SCHEMA and SELECT on system.lakeflow, for the command center's Job runs.
    Never system.ai (grant refuses it). Returns what still waits for confirm: intake stops on it with everything else confirm accepts,
    so a yes never covers a change no stop listed."""
    needs = [("cap-ci", ci_app, "schema", s, ["USE_SCHEMA", "SELECT"]) for s in SYSTEM_SCHEMAS]
    if trace and trace != TRACE_UNAVAILABLE:
        c, s = trace.split(".")[:2]
        needs += [("cap-ci", ci_app, "catalog", c, ["USE_CATALOG"]), ("cap-ci", ci_app, "schema", f"{c}.{s}", ["USE_SCHEMA"]),
                  ("cap-ci", ci_app, "table", trace, ["SELECT"])]
    needs.append((me.user_name, me.user_name, "schema", "system.lakeflow", ["USE_SCHEMA", "SELECT"]))
    todo = []
    for who, principal, securable, name, wanted in needs:
        try:
            missing = lacks(client, securable, name, principal, wanted)
        except PermissionDenied:
            missing = wanted  # can't read its grants: grant_or_fix says who can make them
        except NotFound:
            raise Stop(f"{securable} {name} doesn't exist, or you can't see it: " + (
                "an account admin enables the system schema" if name.startswith("system.") else "check the trace_table widget")) from None
        label = f"access {name}"
        if not missing:
            step(rows, label, "ALREADY", f"{who} has {', '.join(wanted)} on {name} (directly, through a group or a parent)")
        else:
            todo.append((who, principal, securable, name, missing, label))
    def outside(name: str) -> bool:
        return bool(trace) and name.split(".")[0] == trace.split(".")[0] != catalog
    waiting = [f"{', '.join(m)} on {n}" for _, _, _, n, m, _ in todo if outside(n)]
    if waiting and not write:
        step(rows, "trace access", "INFO", f"prepare will ask you to confirm: cap-ci gets {'; '.join(waiting)} in another catalog. "
             f"To accept it, type `{word}` in confirm")
    for who, principal, securable, name, missing, label in todo:
        if write and outside(name) and confirm != word:
            step(rows, label, "TODO", f"{who} lacks {', '.join(missing)} on {name}: waits for confirm")
            continue
        grant_or_fix(client, securable, name, principal, who, missing, write, rows, label)
        if name.startswith("system.") and rows[-1]["result"] in ("TODO", "DONE"):
            rows[-1]["detail"] += " (metastore-wide: every workspace's rows in it, not only this one's)"
        if outside(name) and rows[-1]["result"] == "DONE":
            rows[-1]["detail"] += f" (accepted by `{word}`)"
    if not waiting or not write or confirm == word:
        return []
    return [f"cap-ci gets {'; '.join(waiting)}: the trace table {trace} is in another catalog, and the kit's views copy that table's "
            "prompts and replies (this workspace's requests only) into kit views others read"]


def intake(client, me, write: bool, widgets: dict, volumes: Path, own_source, token_check, now: datetime, rows: list,
           result: dict, upgrading: bool = False, notebook: str = NOTEBOOK) -> None:
    catalog, anchor, env = widgets["catalog"], widgets["release"], widgets["env"]
    if not ENVIRONMENT.fullmatch(env):
        raise Stop(f"environment {env!r}: a lowercase letter, then lowercase letters, digits and hyphens, at most 40 characters")
    if not CATALOG.fullmatch(catalog):
        raise Stop(f"catalog {catalog!r}: the kit's catalog is a name of letters, digits and underscores, since its views name it in SQL")
    # A value typed in a widget wins; a widget left empty takes the stored kit.yaml's (a re-run, an upgrade). The stored file is never
    # rewritten here, and the confirm word is built from these effective values, so a word read in check still holds in prepare.
    stored, source, trouble = stored_inputs(client, volumes, catalog, env)
    taken = {k: v for k, v in stored.items() if not widgets[k]}
    differs = {k: v for k, v in stored.items() if widgets[k] and widgets[k] != v}
    if upgrading and differs:  # an upgrade changes no input: a different value is a config change's, never a typed widget's
        k, v = next(iter(differs.items()))
        raise Stop(f"{k} typed as {widgets[k]!r}, and {source} has {v!r}: leave it blank for an upgrade, or change it with a config change set")
    widgets = {**widgets, **taken}
    trace = widgets["trace_table"]
    if trace and trace != TRACE_UNAVAILABLE and not TABLE.fullmatch(trace):
        raise Stop(f"trace_table {trace!r}: it's <catalog>.<schema>.<table>, each a name of letters, digits and underscores, since the "
                   "kit's views name it in SQL")
    if trace and trace.split(".")[0].lower() == "system":
        raise Stop(f"trace_table {trace!r} is in the system catalog: it's the table the workspace's tracing writes to, in a catalog of yours "
                   "or your org's")
    # Install keeps existing inputs and upgrade copies them. A widget alone cannot opt those inputs out of trace reads.
    if trace == TRACE_UNAVAILABLE and stored.get("trace_table") != trace and (
            upgrading or (widgets["mode"] == "install" and (volumes / catalog / SCHEMA / VOLUME / "config" / env / "kit.yaml").is_file())):
        raise Stop(f'{source} does not specify trace_table: "unavailable". For an installed kit, use an approved config change set.')
    if not any(g.display == "admins" for g in me.groups or []):
        raise Stop(f"{me.user_name} isn't a workspace admin: a workspace admin runs this notebook")
    step(rows, "you", "OK", f"{me.user_name}, a workspace admin")
    try:
        client.catalogs.get(catalog)
    except NotFound:
        raise Stop(f"there's no catalog {catalog!r}: type the kit's catalog (the workspace's default catalog is filled in)") from None
    except DatabricksError as error:
        raise Stop(f"you can't read catalog {catalog!r} ({type(error).__name__}): the kit's catalog must be one you can use") from None
    step(rows, "catalog", "OK", catalog)
    if trouble:
        step(rows, "stored widgets", "INFO", f"{trouble}: not used, so the widgets decide")
    if taken:
        step(rows, "stored widgets", "INFO", f"from {source}, since the widgets are empty: " + ", ".join(f"{k} {v}" for k, v in taken.items()))
    if differs:
        step(rows, "stored widgets", "INFO", f"typed, and not {source}'s, which isn't rewritten: " + ", ".join(
            f"{k} {widgets[k]} (kit.yaml: {v})" for k, v in differs.items()))
    if not release_volume(client, catalog, me.user_name, write, rows):
        return
    inbox = volumes / catalog / SCHEMA / VOLUME
    if not anchor:
        step(rows, "release", "TODO", "no anchor typed",
             f"Upload the release zip to {inbox}, type its anchor (the SHA-256 in cap-kit-<sha12>.manifest.sha256 on the release page) "
             "and run again.")
        return
    if not SHA256.fullmatch(anchor):
        core = re.search(r"[0-9a-f]{64}", anchor)
        around = (anchor[:core.start()], anchor[core.end():]) if core and len(anchor) > 64 else None
        stray = "" if around is None else f": it's {len(anchor)} characters, not 64" if re.search("[0-9a-f]", "".join(around)) else \
            f": it has {around[0]!r} before it and {around[1]!r} after it"  # a hex stray can't be placed, so only the count
        raise Stop(f"{anchor!r} isn't an anchor{stray}: it's the 64 lowercase hex characters in cap-kit-<sha12>.manifest.sha256 on the "
                   "release page, and nothing else")
    found = find_release(inbox, anchor)
    if found is None:
        names = [p.name for p in uploads(inbox)]
        step(rows, "release", "TODO", f"no zip in {inbox} is the release with that anchor ("
             + (f"zips there: {', '.join(names)})" if names else "no zips there)"),
             "Upload that release's cap-kit-<sha12>.zip, or check the anchor against the release page. This notebook never shows an "
             "uploaded zip's anchor: the one to trust is the release page's.")
        return
    path, data = found
    with tempfile.TemporaryDirectory(prefix="cap-bootstrap-") as tmp:
        checked = check_release(data, anchor, Path(tmp))
        result["commit"] = checked["commit"]
        step(rows, "release", "OK", f"{path.name}: commit {checked['commit']}, {checked['files']} files, each as its MANIFEST lists, "
             "and MANIFEST is the anchor you typed")
        source = own_source()
        if source is None:
            step(rows, "notebook", "INFO", "couldn't read this notebook's own source, so it can't tell whether it's this release's")
        elif not same_notebook(source, checked["kit"], notebook):
            raise Stop(f"this notebook isn't this release's {notebook}: import the notebook from the same release zip, and run that")
        else:
            step(rows, "notebook", "OK", f"this notebook is the release's {notebook}")
        ci = read_record(inbox / "config" / env / "identities.json").get("service_principals", {}).get("cap-ci") or {}
        ci_app = ci.get("application_id")
        record_at = f"{kit_folder_of(inbox, env, ci_app).rstrip('/')}/{INSTALL_RECORD}" if ci_app else None
        if widgets["mode"] in ("approve", "apply") and trace == TRACE_UNAVAILABLE and stored.get("trace_table") != trace:
            # Only the selected draft can retire a live trace destination. Keep its verified pairs for the plan envelope.
            record, why = install_of(client, record_at, env) if record_at else (None, "no cap-ci identity")
            if record is None:
                raise Stop(f"can't verify the trace_table change against the install record: {why}")
            changes = module_from_zip(io.BytesIO(data), anchor, CHANGES_PY)
            result["trace_opt_out"] = trace_opt_out_change(volumes, catalog, env, widgets["change"], record, anchor, checked["kit"], changes)
        preflight(client, me, catalog, trace, ci_app, preflight_table(checked["kit"]), rows, result, env, record_at)
        folder = inbox / anchor
        wheel = checked["wheel"]
        content = wheel_content(wheel)
        for name, payload in ((f"cap-kit-{checked['commit'][:12]}.zip", data), (wheel.name, wheel.read_bytes())):
            outcome = store(folder, name, payload, write)
            result["stored"][name] = {"sha256": sha256(payload), **({"record_sha256": content} if name == wheel.name else {})}
            step(rows, "store", outcome, str(folder / name) + (f" (its RECORD's SHA-256: {content})" if name == wheel.name else ""),
                 "Run with mode install (or upgrade) to store it." if outcome == "TODO" else "")
        adopt = {a.strip() for a in widgets["adopt"].split(",") if a.strip()}
        if write:  # the inputs need it: stop before the identities are made, not after
            typed_warehouse(client, widgets)
        record = identities(client, me, write, catalog, env, widgets["account"], adopt, inbox, token_check, now, rows, result)
        if record is not None:
            word = confirm_word(anchor, env, catalog, trace)
            waiting = step1_access(client, me, write, catalog, record["service_principals"]["cap-ci"]["application_id"], trace,
                                   widgets["confirm"], word, rows)
            env_inputs(client, me, write, catalog, env, record, widgets, checked["kit"], inbox, rows, result, waiting, word)
            result["developer_pages"] = developer_pages(checked["kit"], client.config.host.rstrip("/"), catalog, env)
            if write:  # prepare; install records it at its end. check, reopen and remove run no SQL
                secret_expiry(client, catalog, result["warehouse"], record["service_principals"]["cap-trial"],
                              result.get("trial_secret"), rows)


def deploy_job(catalog: str, anchor: str, env: str, ci_app: str, zip_name: str, wheel_name: str, approvers: str,
               pause_status: str) -> dict:
    """The cap-deploy Job's settings (Jobs API 2.2), from the stored release: cap-deploy's wheel from releases/<anchor>/ on serverless
    environment 4 (Python 3.12, which the wheel needs), run as cap-ci in bootstrap mode with the environment's inputs from
    releases/config/<env>/. One run at a time, the rest queued: two deploys at once could interleave their saved plans (gap 79).
    cap-deploy's write modes run only as a run of this Job (PR-2a-7): the task passes its own run ID, and Job parameters pick the mode
    (a run-now with job_parameters {"mode": "remove", "dry_run": "true", "discard_history": "true"} lists what a removal would delete),
    so the argv a run gets is always this spec's. PR-2b-3b adds the change and the approved plan run as parameters (empty by default),
    and the approvers group's SCIM ID as a literal, which cap-deploy binds (JOB_BOUND): a run-now can't swap it. The nightly drift check:
    a schedule (DRIFT_CRON, UTC) in pause_status (reset_job's to choose: no default here), and the mode parameter's default drift-check,
    since a scheduled run takes the defaults:
    every run this notebook or the command center starts passes its mode, so a run without one only plans."""
    if not SCIM_ID.fullmatch(approvers or ""):
        raise Stop("cap-deploy's Job needs the approvers group's ID: run install (or the recovery notebook's prepare), which makes the group")
    releases = f"/Volumes/{catalog}/{SCHEMA}/{VOLUME}"
    return {
        "name": f"cap-deploy-{env}",
        "tags": {"cap_kit": "bootstrap", "cap_env": env},
        "run_as": {"service_principal_name": ci_app},
        "max_concurrent_runs": 1,
        "queue": {"enabled": True},
        "schedule": {"quartz_cron_expression": DRIFT_CRON, "timezone_id": "UTC", "pause_status": pause_status},
        "parameters": [{"name": "mode", "default": "drift-check"}, {"name": "dry_run", "default": "false"},
                       {"name": "discard_history", "default": "false"}, {"name": "change", "default": ""},
                       {"name": "plan_run", "default": ""}],
        "timeout_seconds": DEPLOY_JOB_TIMEOUT,
        "environments": [{"environment_key": "deploy", "spec": {
            "environment_version": "4", "dependencies": [f"{releases}/{anchor}/{wheel_name}", SDK_PIN]}}],
        "tasks": [{"task_key": "cap_deploy", "environment_key": "deploy", "disable_auto_optimization": True,
                   "timeout_seconds": DEPLOY_JOB_TIMEOUT,
                   "python_wheel_task": {"package_name": "cap_kit_ops", "entry_point": "run", "parameters": [
                       "--release-zip", f"{releases}/{anchor}/{zip_name}", "--release", anchor, "--env", env,
                       "--mode", "{{job.parameters.mode}}", "--dry-run={{job.parameters.dry_run}}",
                       "--discard-history={{job.parameters.discard_history}}", "--job-run", "{{job.run_id}}",
                       "--config", f"{releases}/config/{env}", "--change-id={{job.parameters.change}}",
                       "--plan-run={{job.parameters.plan_run}}", "--approvers-group", approvers]}}],
    }


def holds(actual, wanted) -> bool:
    """Whether the Jobs API's settings hold every field the spec sets (the API adds its own defaults)."""
    if isinstance(wanted, dict):
        return isinstance(actual, dict) and all(k in actual and holds(actual[k], v) for k, v in wanted.items())
    if isinstance(wanted, list):
        return isinstance(actual, list) and len(actual) == len(wanted) and all(holds(a, w) for a, w in zip(actual, wanted))
    return actual == wanted


def not_ready(rows: list, mode: str) -> None:
    """install, upgrade and reopen go on only once a check of everything prepare makes found it all in place: any TODO, FIX or STOP
    stops them. reopen is emergency recovery of a started install: the cap_ops grants for approvers and cap-eval (OPS_ACCESS) are listed
    for it, never in its way."""
    waiting = [f"{r['step']} ({r['result']})" for r in rows if r["result"] in ("TODO", "FIX", "STOP")]
    if mode == "reopen":
        labels = {line[1] for line in OPS_ACCESS} | {f"grant {who} cap_ops" for who in ("approvers", "cap-eval")}
        later = [f"{r['step']} ({r['result']})" for r in rows if r["step"] in labels and r["result"] in ("TODO", "FIX", "STOP")]
        if later:
            step(rows, "reopen gate", "INFO", "not needed to resume a started install, so not in its way: " + "; ".join(later))
        waiting = [w for w in waiting if w not in later]
    if waiting:
        again = f"fix what the rows show, then run {mode} again" if mode in MAIN_MODES else "run the recovery notebook's prepare, and fix what it shows"
        raise Stop(f"{mode} needs everything prepare makes, in place: {again}. Not ready: " + "; ".join(waiting))


def cap_ci_of(result: dict) -> str | None:
    return ((result.get("identities") or {}).get("service_principals", {}).get("cap-ci") or {}).get("application_id")


def jobs_named(client, name: str) -> list[dict]:
    """Every Job of the name, from every page: a second one on a later page still counts."""
    found, token = [], None
    while True:
        page = client.api_client.do("GET", "/api/2.2/jobs/list", query={"name": name, **({"page_token": token} if token else {})}) or {}
        found += page.get("jobs") or []
        token = page.get("next_page_token")
        if not (page.get("has_more") and token):
            return found


def install_job(client, me, catalog: str, env: str, inbox: Path, rows: list, result: dict, clock=time.monotonic,
                sleep=time.sleep) -> None:
    """install, part one (PR-4b-1): the Job cap-deploy-<env>, made, or reset to this release's spec if this notebook made it, then read
    back. It starts nothing. Only after a check of everything prepare makes found it all in place: any TODO, FIX or STOP stops it,
    whatever the row. install is the step that deploys, so a row that can't be confirmed (cap-eval's rule set unreadable, cap-trial's
    secret about to expire) waits for the admin, as prepare's own FIX rows say."""
    not_ready(rows[result.get("judged_from", 0):], "install")
    job_id = reset_job(client, me, catalog, env, rows, result)
    without_command_center(client, me, job_id, env, rows)
    ok = start_and_watch(client, job_id, rows, result, clock, sleep)
    finish_install(client, catalog, env, inbox, ok, rows, result, sleep)  # stops unless the run succeeded and the record says so
    with_command_center(client, me, job_id, env, rows)


def command_center_sp(client) -> str | None:
    """cap-admin's service principal, by its application ID (how a Job's ACL names it), or None before cap-deploy's admin stage made
    the app."""
    try:
        app = client.api_client.do("GET", f"/api/2.0/apps/{COMMAND_CENTER}") or {}
    except NotFound:
        return None
    sp = app.get("service_principal_client_id")
    return sp if isinstance(sp, str) and sp else None


def job_direct(client, job_id: int) -> list[str]:
    """The Job's direct permissions, as "<principal>: <level>", sorted; inherited ones (admins' CAN_MANAGE, every Job's) left out."""
    acl = (client.api_client.do("GET", f"/api/2.0/permissions/jobs/{job_id}") or {}).get("access_control_list") or []
    return sorted(f"{a.get('user_name') or a.get('group_name') or a.get('service_principal_name')}: {p['permission_level']}"
                  for a in acl for p in a.get("all_permissions") or [] if not p.get("inherited"))


def without_command_center(client, me, job_id: int, env: str, rows: list) -> None:
    """Before a bootstrap, remove or approvals-table run (M7): the Job's direct permissions set to yours alone, which takes cap-admin's
    run rights away, then read back. cap-deploy refuses those modes while anyone else holds one (OWNER_ONLY_MODES), so a run the
    command center started is never one of them. Only install's or approvals-table's success gives them back; until then the command
    center can't start runs."""
    mine = [f"{me.user_name}: IS_OWNER"]
    if job_direct(client, job_id) != mine:
        client.api_client.do("PUT", f"/api/2.0/permissions/jobs/{job_id}",
                             body={"access_control_list": [{"user_name": me.user_name, "permission_level": "IS_OWNER"}]})
        if job_direct(client, job_id) != mine:
            raise Stop(f"cap-deploy-{env} (job {job_id}) still grants more than your ownership: take the others' permissions away, then "
                       "run again")
        step(rows, "command center runs", "INFO", f"taken away for this run: cap-deploy-{env} is yours alone until it succeeds")


def with_command_center(client, me, job_id: int, env: str, rows: list) -> None:
    """After install's or approvals-table's success, read back (M7): cap-admin's service principal may start the Job's runs again
    (CAN_MANAGE_RUN), never while a run of it is going. A problem is a FIX row, never a stop: the install stands, and the command
    center just can't start runs."""
    name = f"cap-deploy-{env}"
    going = active_runs_of(client, job_id)
    if going:
        step(rows, "command center runs", "FIX", f"run {going[0]['run_id']} of {name} is {run_state(going[0])[0]}, so cap-admin wasn't "
             "given its run rights back", "Run install again, or the recovery notebook's approvals-table, once it has ended.")
        return
    try:
        sp = command_center_sp(client)
    except DatabricksError as error:
        step(rows, "command center runs", "FIX", f"{COMMAND_CENTER} can't be read as you ({type(error).__name__}), so it wasn't given its "
             "run rights back", "Run install again, or the recovery notebook's approvals-table, once it can be read.")
        return
    if sp is None:
        step(rows, "command center runs", "INFO", f"no {COMMAND_CENTER} app yet: nothing can start {name}'s runs but you")
        return
    if job_direct(client, job_id) != sorted([f"{me.user_name}: IS_OWNER", f"{sp}: {CC_RUNS}"]):
        client.api_client.do("PATCH", f"/api/2.0/permissions/jobs/{job_id}",
                             body={"access_control_list": [{"service_principal_name": sp, "permission_level": CC_RUNS}]})
    if job_direct(client, job_id) != sorted([f"{me.user_name}: IS_OWNER", f"{sp}: {CC_RUNS}"]):
        step(rows, "command center runs", "FIX", f"{name}'s permissions don't read back as yours plus {COMMAND_CENTER}'s {CC_RUNS}",
             "Run install again, or the recovery notebook's approvals-table.")
        return
    step(rows, "command center runs", "DONE", f"{COMMAND_CENTER} ({sp}) may start {name}'s plan and apply runs ({CC_RUNS}); cap-deploy "
         "refuses it bootstrap, remove and approvals-table")


def reset_job(client, me, catalog: str, env: str, rows: list, result: dict) -> int:
    """cap-deploy-<env>, made, or reset to this release's spec if this notebook made it, then read back with its access: install's first
    part, which approve, apply and approvals-table share (each runs the Job on the release typed here). Returns its ID."""
    ci_app = cap_ci_of(result)
    names = sorted(result["stored"])
    zip_name = next((n for n in names if n.endswith(".zip")), None)
    wheel_name = next((n for n in names if n.endswith(".whl")), None)
    if not (ci_app and zip_name and wheel_name and result.get("release")):
        raise Stop("install needs the checked release, its two stored copies and cap-ci's identity: run install again")
    approvers = str((((result.get("identities") or {}).get("approvers_group")) or {}).get("id") or "")
    name = f"cap-deploy-{env}"
    found = jobs_named(client, name)
    # the admin's choice for the nightly drift check, kept across a reset: UNPAUSED stays so, and anything else (none yet) is PAUSED
    # (read from jobs/get: jobs/list's settings aren't promised to carry the schedule)
    kept = ((((client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": found[0]["job_id"]}) or {}).get("settings") or {})
             .get("schedule") or {}).get("pause_status") if len(found) == 1 else None)
    spec = deploy_job(catalog, result["release"], env, ci_app, zip_name, wheel_name, approvers,
                      "UNPAUSED" if kept == "UNPAUSED" else "PAUSED")
    if len(found) > 1:
        raise Stop(f"{len(found)} Jobs are named {name}: delete the ones this notebook didn't make, then run install again")
    if found:
        job = found[0]
        tags = (job.get("settings") or {}).get("tags") or {}
        if job.get("creator_user_name") != me.user_name or tags.get("cap_kit") != "bootstrap":
            raise Stop(f"a Job named {name} exists (job {job['job_id']}, made by {job.get('creator_user_name')}), and this notebook "
                       "didn't make it: rename or delete it, then run install again")
        job_id = job["job_id"]
        client.api_client.do("POST", "/api/2.2/jobs/reset", body={"job_id": job_id, "new_settings": spec})
        done = f"job {job_id}, reset to this release's spec"
    else:
        job_id = client.api_client.do("POST", "/api/2.2/jobs/create", body=spec)["job_id"]
        done = f"job {job_id}, made"
    settings = (client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": job_id}) or {}).get("settings") or {}
    if not holds(settings, spec):
        raise Stop(f"{name} (job {job_id}) doesn't read back as this release's spec: run install again")
    result["deploy_job"] = {"job_id": job_id, "name": name}
    nightly = "on, daily at 03:30 UTC" if spec["schedule"]["pause_status"] == "UNPAUSED" else "off (paused)"
    step(rows, "deploy job", "DONE", f"{name}: {done}; runs cap-deploy {zip_name} as cap-ci ({ci_app}), one run at a time; its nightly "
         f"drift check is {nightly}")
    direct = job_direct(client, job_id)
    mine = f"{me.user_name}: IS_OWNER"
    cc = None
    if direct != [mine] and len(direct) == 2 and mine in direct:  # cap-admin's run rights (M7), by the app's own service principal
        try:
            sp = command_center_sp(client)
        except DatabricksError as error:
            raise Stop(f"{COMMAND_CENTER} can't be read as you ({type(error).__name__}), so who else may run {name} can't be told") from None
        cc = f"{sp}: {CC_RUNS}" if sp else None
    if direct != [mine] and direct != sorted([mine, cc or mine]):
        raise Stop(f"{name} (job {job_id}) grants {', '.join(direct) or 'nobody'}: only you may manage it, and only you and "
                   f"{COMMAND_CENTER} may run it (workspace admins can, as on every Job). Remove the others' permissions, then run install "
                   "again")
    step(rows, "deploy job access", "OK", f"only you ({me.user_name}, its owner) and workspace admins"
         + (f", and {COMMAND_CENTER}'s {CC_RUNS} (plan and apply only)" if direct != [mine] else ""))
    return job_id


def finish_install(client, catalog: str, env: str, inbox: Path, ok: bool, rows: list, result: dict, sleep) -> None:
    ci_app = cap_ci_of(result)
    record_at = f"{kit_folder_of(inbox, env, ci_app).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, record_at, env)
    if record is None:
        recorded = "FIX"
        step(rows, "install record", recorded, why)
    elif record["release"] != result["release"]:
        recorded = "FIX"
        step(rows, "install record", recorded, f"{record_at}: release {record['release'][:12]}, {record['status']}, not this install's "
             f"release {result['release'][:12]}: cap-deploy's one-shot rule refuses another release on an installed environment")
    else:
        finished = record["status"] == "finished"
        recorded = "OK" if finished or not ok else "FIX"
        step(rows, "install record", recorded, f"{record_at}: release {record['release'][:12]}, {record['status']}"
             + ("" if finished or not ok else ": the run succeeded but didn't finish the record"))
    if not ok:
        raise Stop(f"cap-deploy's run {result['deploy_run']} didn't deploy this release: the rows above say why. Fix that, then run "
                   "install again")
    if recorded != "OK":  # the run succeeded, but the install record doesn't say this release's install is finished
        raise Stop(f"cap-deploy's run {result['deploy_run']} succeeded, and the install record isn't this release's, finished: the row "
                   "above says why")
    trial = (((result.get("identities") or {}).get("service_principals") or {}).get("cap-trial")) or {}
    if result.get("warehouse") and trial.get("application_id"):  # Terraform has made the table by now
        secret_expiry(client, catalog, result["warehouse"], trial, result.get("trial_secret"), rows, sleep)
    if result.get("developer_pages"):
        write_developer_pages(inbox, result.pop("developer_pages"), catalog, rows)


def run_state(run: dict) -> tuple[str, str | None]:
    """A run's state and, once it has ended, how (Jobs API 2.2's status, or the older state fields)."""
    status = run.get("status") or {}
    if status.get("state"):
        return status["state"], (status.get("termination_details") or {}).get("code")
    old = run.get("state") or {}
    return old.get("life_cycle_state") or "UNKNOWN", old.get("result_state")


def deploy_steps(logs: str) -> list[dict]:
    """cap-deploy's own steps from its task's log: one JSON object per line, each with a step. Anything else isn't shown."""
    found = []
    for line in logs.splitlines():
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if isinstance(o, dict) and isinstance(o.get("step"), str):
            found.append(o)
    return found


def step_row(o: dict) -> tuple[str, str]:
    """A cap-deploy step as a row: its result, and its fields (never values: cap-deploy prints counts and keys only), the change
    keys cut to SHOWN_CHANGES."""
    fields = {k: v for k, v in o.items() if k not in ("step", "t")}
    for k in ("changes", "tail"):
        if isinstance(fields.get(k), list) and len(fields[k]) > SHOWN_CHANGES:
            fields[k] = fields[k][:SHOWN_CHANGES] + [f"... {len(fields[k]) - SHOWN_CHANGES} more"]
    # queued_after: a run queued while a removal ran will install afresh on the emptied workspace (PR-2a-7)
    result = "STOP" if o["step"] == "refused" else "FIX" if fields.get("ok") is False or o["step"] == "queued_after" else "OK"
    return result, json.dumps(fields)[:600]


# The Job's parameters per kind of run (PR-2a-7: cap-deploy checks its own run's against its argv). install passes them explicitly.
BOOTSTRAP_RUN = {"mode": "bootstrap", "dry_run": "false", "discard_history": "false"}
REMOVE_DRY = {"mode": "remove", "dry_run": "true", "discard_history": "true"}
REMOVE_GO = {"mode": "remove", "dry_run": "false", "discard_history": "true"}
DRY_RUN_HOURS = 24  # a removal follows a dry run no older than this: what's in core's schemas can change by hand


def active_runs_of(client, job_id: int) -> list[dict]:
    """The Job's active runs, a run going before one queued behind it (WAITING_FOR_RETRY too)."""
    waiting = ("QUEUED", "PENDING", "BLOCKED", "WAITING")
    return sorted((client.api_client.do("GET", "/api/2.2/jobs/runs/list", query={"job_id": job_id, "active_only": "true"}) or {})
                  .get("runs") or [], key=lambda r: (run_state(r)[0].startswith(waiting), r.get("start_time") or float("inf")))


def run_params(client, run: dict) -> dict:
    """A run's effective Job parameters (each one's value, or else its default), from the listing or else runs/get."""
    got = run if run.get("job_parameters") is not None else (
        client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": run["run_id"]}) or {})
    return {q.get("name"): q.get("value", q.get("default")) for q in got.get("job_parameters") or []}


def start_run(client, job_id: int, params: dict, rows: list, what: str) -> int:
    run_id = client.api_client.do("POST", "/api/2.2/jobs/run-now", body={"job_id": job_id, "job_parameters": params})["run_id"]
    step(rows, "deploy run", "DONE", f"run {run_id} of job {job_id} started: {what}")
    return run_id


def watch_run(client, run_id: int, rows: list, mode: str, clock, sleep) -> tuple[str | None, list[dict]]:
    """Wait for a run to end, then show cap-deploy's steps. Returns how it ended and the steps."""
    began = clock()
    while True:
        run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": run_id}) or {}
        state, how = run_state(run)
        if state in ("TERMINATED", "SKIPPED", "INTERNAL_ERROR"):
            break
        if clock() - began >= DEPLOY_JOB_TIMEOUT + WATCH_MARGIN:
            raise Stop(f"run {run_id} is still {state} after {(DEPLOY_JOB_TIMEOUT + WATCH_MARGIN) // 60} min of watching: run {mode} "
                       "again to keep watching it (it never starts a second run while one is going)")
        sleep(10 if clock() - began < 60 else 30)
    task = next((t.get("run_id") for t in run.get("tasks") or []), None)
    output = {}
    if task:  # the output belongs to the task's run, not the Job's
        output = client.api_client.do("GET", "/api/2.2/jobs/runs/get-output", query={"run_id": task}) or {}
    steps = deploy_steps(output.get("logs") or "")
    for o in steps:
        outcome, detail = step_row(o)
        step(rows, f"deploy {o['step']}", outcome, detail)
    if output.get("logs_truncated"):
        step(rows, "deploy log", "INFO", f"the Jobs API cut run {run_id}'s log, so its last steps may be missing here: open the run")
    took = f"in {round((run['end_time'] - run['start_time']) / 1000)} s" if run.get("end_time") and run.get("start_time") else \
        f"after {round(clock() - began)} s of watching"  # the run's own time: a run that had ended before the watch took 0 s of it
    step(rows, "deploy result", "OK" if how == "SUCCESS" else "FIX", f"run {run_id}: {how or state}, {took}")
    return how or state, steps


def start_and_watch(client, job_id: int, rows: list, result: dict, clock, sleep) -> bool:
    """install, part two (PR-4b-2): start the Job, unless a run of it is already going, which is watched instead (a second run would
    plan and deploy the same release again), then wait for it to end and show cap-deploy's steps. True if the run succeeded. A removal
    going, or queued, isn't the install: install stops rather than watching it (PR-2a-7). Nor is the nightly drift check, which only
    plans: install starts its own run, which queues behind it (the Job runs one at a time)."""
    active = []
    for run in active_runs_of(client, job_id):
        given = run_params(client, run)
        if given.get("mode") == "remove":
            what = "listing what a removal would delete (a dry run)" if given.get("dry_run") == "true" else "removing this install"
            raise Stop(f"run {run['run_id']} of job {job_id} is {what} ({run_state(run)[0]}): wait for it to end, then run install "
                       "again" + ("" if given.get("dry_run") == "true" else ", which installs afresh"))
        if given.get("mode") == "drift-check":
            step(rows, "deploy run", "INFO", f"run {run['run_id']} is the nightly drift check ({run_state(run)[0]}), which only plans: "
                 "this install's run queues behind it")
            continue
        active.append(run)
    if active:
        run_id = active[0]["run_id"]
        step(rows, "deploy run", "INFO", f"run {run_id} is already {run_state(active[0])[0]}: watching it, not starting another")
    else:
        run_id = start_run(client, job_id, BOOTSTRAP_RUN, rows, "bootstrap")
    result["deploy_run"] = run_id
    how, steps = watch_run(client, run_id, rows, "install", clock, sleep)
    result["deploy_result"] = how
    deployed = next((o.get("release") for o in steps if o["step"] == "start"), None)
    if deployed is None:
        step(rows, "deploy release", "FIX", f"run {run_id}'s log has no start step, so which release it deployed can't be told: open "
             "the run")
    elif deployed != result["release"]:
        step(rows, "deploy release", "FIX", f"run {run_id} deployed release {deployed[:12]}, not the one typed here "
             f"({result['release'][:12]}): it was going before install reset the Job. Run install again once it has ended")
    return how == "SUCCESS" and deployed == result["release"]  # another release's run, or one that can't be told, doesn't install this


def removal_ready(rows: list, result: dict) -> None:
    """remove needs less than install: this release checked and its two copies stored (the Job runs the stored wheel), and the kit's
    identities (cap-ci's, whose home holds the record). A TODO or FIX elsewhere (a secret near its expiry, a pre-flight row, a trace
    table not typed) isn't in a removal's way: it's listed, not enforced."""
    stores = [r for r in rows if r["step"] == "store"]
    if not result.get("release") or len(stores) != 2 or any(r["result"] != "ALREADY" for r in stores) or not cap_ci_of(result):
        raise Stop("remove needs this release checked and stored, and the kit's identities: run install or upgrade with this release first (or the recovery notebook's prepare)")
    others = [f"{r['step']} ({r['result']})" for r in rows if r["result"] in ("TODO", "FIX")]
    if others:
        step(rows, "remove gate", "INFO", "not needed for a removal, so not in its way: " + "; ".join(others))


def remove_word(env: str, release: str, dry_run: int) -> str:
    """remove's confirm word: the environment, the release and the dry run the admin read, so neither a yes nor a word from an
    older dry run, another environment or another release counts."""
    return f"remove {env} {release[:12]} after dry run {dry_run}"


# What a removal leaves, and who removes it (the playbook's manual steps, PR-6): shown after every removal.
REMOVAL_LEAVES = ("the kit's four service principals and their secrets, and cap_secrets; the approvers account group "
                  "cap-approvers-<workspace_id>-<env> and the blind-reviewers account group cap-reviewers-<workspace_id>-<env> "
                  "(their manager or an account admin deletes them); cap_ops with its volumes releases, inputs and "
                  "changes (the stored releases and your inputs, the applied inputs, the change sets); the "
                  "Job cap-deploy-<env>; cap-ci in admins, and its catalog grants (USE_CATALOG, USE_SCHEMA, CREATE_SCHEMA, MANAGE); "
                  "cap-eval's rule set (cap-ci as its manager); cap-ci's grants on system.ai_gateway, system.billing and the trace table; "
                  "your system.lakeflow grant and your servicePrincipal.user role on cap-ci; the USE_CATALOG cap-deploy added (add-only, "
                  "never removed); the published coding-agent config (its API has no DELETE: publish the one pre-flight check 6 said to "
                  "save). You remove these by hand, if you mean to")


def remove(client, me, env: str, inbox: Path, typed: str, rows: list, result: dict, now: datetime, clock, sleep) -> None:
    """remove (PR-4b-4): cap-deploy's removal of this environment's install, through its Job (PR-2a-7: write modes run only as a run
    of it). A run without the word is a dry run: it lists what the removal deletes, eval history included, and gives a word naming
    it. With that word, and only while that dry run is the Job's latest run, a successful dry run of this release that ended within
    DRY_RUN_HOURS, the removal runs, is watched, and the record is read back as gone. A removal already going is watched again."""
    removal_ready(rows, result)
    ci_app = cap_ci_of(result)
    record_at = f"{kit_folder_of(inbox, env, ci_app).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, record_at, env)
    name = f"cap-deploy-{env}"
    jobs = [j for j in jobs_named(client, name) if ((j.get("settings") or {}).get("tags") or {}).get("cap_kit") == "bootstrap"]
    if record is None:
        ended = ended_removal(client, jobs[0]["job_id"], result["release"]) if len(jobs) == 1 and why.startswith(NO_RECORD) else None
        if ended:  # e.g. the removal ended while the notebook wasn't watching (its session ended, or it was stopped): show how
            step(rows, "deploy run", "INFO", f"run {ended}, the Job's latest, was the removal of this install: its steps follow")
            return removed(client, ended, record_at, env, rows, result, clock, sleep)
        raise Stop(f"nothing to remove: {why}" if why.startswith(NO_RECORD) else why)
    rel = record["release"]
    if rel != result["release"]:
        raise Stop(f"the install is release {rel[:12]}: run remove with its anchor (cap-deploy removes only the release its install names)")
    if len(jobs) != 1:
        raise Stop(f"{len(jobs)} Jobs named {name} were made by this notebook: there must be one. Run install for this release first")
    job_id = jobs[0]["job_id"]
    params = ((((client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": job_id}) or {}).get("settings") or {})
               .get("tasks") or [{}])[0].get("python_wheel_task") or {}).get("parameters") or []
    spec_rel = params[params.index("--release") + 1] if "--release" in params[:-1] else None
    if spec_rel != rel:
        raise Stop(f"{name} runs release {(spec_rel or 'none')[:12]}, and the install is release {rel[:12]}: run install with this "
                   "release first, which resets the Job to it")
    for run in active_runs_of(client, job_id):
        if drift_check_run(client, run):  # it only plans: the removal queues behind it, and cap-deploy's remove doesn't wait on it
            continue
        given = run_params(client, run)
        if given.get("mode") == "remove" and given.get("dry_run") == "false":  # reattach: a removal of this release, going
            step(rows, "deploy run", "INFO", f"run {run['run_id']} is already removing this install ({run_state(run)[0]}): watching it")
            return removed(client, run["run_id"], record_at, env, rows, result, clock, sleep)
        raise Stop(f"run {run['run_id']} of {name} is {run_state(run)[0]}: wait for it to end, then run remove again")
    named = re.fullmatch(rf"remove {re.escape(env)} {re.escape(rel[:12])} after dry run ([0-9]+)", typed)
    why_not = dry_run_ok(client, job_id, int(named[1]), rel, now) if named else "no word"
    without_command_center(client, me, job_id, env, rows)  # never given back: a removal's last run is a person's
    if named and not why_not:
        pause_drift_check(client, job_id, rows)  # the Job outlives the removal: its nightly check has nothing left to check
        run_id = start_run(client, job_id, REMOVE_GO, rows, f"the removal of release {rel[:12]}, after dry run {named[1]}")
        return removed(client, run_id, record_at, env, rows, result, clock, sleep)
    if typed:
        step(rows, "confirm", "TODO", f"confirm holds `{typed}`, which isn't the word for this install's latest dry run"
             + (f" ({why_not})" if named else "") + ": a new dry run runs now")
    run_id = start_run(client, job_id, REMOVE_DRY, rows, "a dry run: it lists what the removal deletes, and deletes nothing")
    result["deploy_run"] = run_id
    how, _ = watch_run(client, run_id, rows, "remove", clock, sleep)
    if how != "SUCCESS":
        raise Stop(f"the dry run {run_id} didn't succeed ({how}): the rows above say why. Nothing was removed")
    word = remove_word(env, rel, run_id)
    step(rows, "remove", "TODO", f"run {run_id} listed what removing release {rel[:12]} deletes (above): core's schemas with every table "
         f"in them, the eval history included. Nothing was deleted. To remove it, type `{word}` in confirm and run remove again",
         "Run remove without the word whenever you only want the list: each run makes a new dry run, and retires the last word.")


def pause_drift_check(client, job_id: int, rows: list) -> None:
    """The Job's schedule, the nightly drift check, set PAUSED and read back (remove's step before its run)."""
    settings = (client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": job_id}) or {}).get("settings") or {}
    schedule = settings.get("schedule")
    if not schedule or schedule.get("pause_status") == "PAUSED":
        step(rows, "nightly check", "OK", "off (paused)" if schedule else "none on this Job")
        return
    client.api_client.do("POST", "/api/2.2/jobs/update", body={"job_id": job_id, "new_settings": {"schedule": {**schedule, "pause_status": "PAUSED"}}})
    after = (((client.api_client.do("GET", "/api/2.2/jobs/get", query={"job_id": job_id}) or {}).get("settings") or {}).get("schedule") or {})
    if after.get("pause_status") != "PAUSED":
        raise Stop(f"job {job_id}'s nightly drift check doesn't read back as paused: pause it on the Job's page, then run the recovery notebook's remove again")
    step(rows, "nightly check", "DONE", "paused: the Job outlives the removal, and its check has nothing left to check")


def latest_run_id(client, job_id: int) -> int | None:
    """The Job's latest run (runs/list lists runs newest first, queued and running ones included), or None."""
    return ((client.api_client.do("GET", "/api/2.2/jobs/runs/list", query={"job_id": job_id, "limit": 1}) or {}).get("runs")
            or [{}])[0].get("run_id")


def started_release(client, run: dict) -> str | None:
    """The release a run's cap-deploy start step names, from its task's log (the output belongs to the task's run), or None."""
    task = next((t.get("run_id") for t in run.get("tasks") or []), None)
    logs = ((client.api_client.do("GET", "/api/2.2/jobs/runs/get-output", query={"run_id": task}) or {}).get("logs") or "") if task else ""
    return next((o.get("release") for o in deploy_steps(logs) if o["step"] == "start"), None)


def ended_removal(client, job_id: int, release: str) -> int | None:
    """The Job's latest run, if it was a removal (not a dry run) of this release: the record is gone because it removed the install,
    so remove shows that run rather than "nothing to remove". Anything else, None."""
    latest = latest_run_id(client, job_id)
    if not latest:
        return None
    run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": latest}) or {}
    if run_params(client, run) != REMOVE_GO:
        return None
    return latest if started_release(client, run) == release else None


def dry_run_ok(client, job_id: int, run_id: int, release: str, now: datetime) -> str:
    """Why a dry run can't stand for a removal, or "" if it can: it must be the Job's latest run, have ended in success within
    DRY_RUN_HOURS, as a removal dry run (its parameters) of this release (its start step)."""
    latest = latest_run_id(client, job_id)
    if latest != run_id:
        return f"run {latest} has run since"
    run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": run_id}) or {}
    if run_state(run) != ("TERMINATED", "SUCCESS"):
        return f"run {run_id} is {run_state(run)[0]}, {run_state(run)[1]}"
    if run_params(client, run) != REMOVE_DRY:
        return f"run {run_id} wasn't a removal's dry run"
    ended = run.get("end_time") or 0
    if now.timestamp() * 1000 - ended > DRY_RUN_HOURS * 3600 * 1000:
        return f"run {run_id} ended more than {DRY_RUN_HOURS} h ago"
    started = started_release(client, run)
    if started != release:
        return f"run {run_id} was a dry run of release {(started or 'unknown')[:12]}"
    return ""


def removed(client, run_id: int, record_at: str, env: str, rows: list, result: dict, clock, sleep) -> None:
    """The removal's run watched to its end, then the record read back as gone, then what a removal leaves."""
    result["deploy_run"] = run_id
    how, steps = watch_run(client, run_id, rows, "remove", clock, sleep)
    result["deploy_result"] = how
    record, why = install_of(client, record_at, env)
    if how != "SUCCESS" and record is None and why.startswith(NO_RECORD):  # a dry run can't start without a record: never ask for one
        if any(o["step"] == "install_record" and o.get("removed") is True for o in steps):  # cap-deploy deletes it last, after every
            # stage and the state project, so this run failed after that (its read-back, say)
            raise Stop(f"the removal {run_id} ended {how} after it had deleted {record_at}, which it does last, after every stage and "
                       f"the state project: the rows above show its last steps. remove needs a record, so it has nothing left to run: "
                       f"open run {run_id} to see why it ended so")
        raise Stop(f"the removal {run_id} ended {how}, and {record_at} is gone, but its steps don't show this run deleting it (it may "
                   "have, with its check of the delete refused, or it went another way, by hand say): look at the run and at what's still "
                   "there before anything else. remove needs a record, so it has nothing to run")
    if how != "SUCCESS":
        raise Stop(f"the removal {run_id} didn't succeed ({how}): the rows above say what it removed and why it stopped. Run remove "
                   "again once it's fixed: a dry run first")
    if record is not None or not why.startswith(NO_RECORD):
        raise Stop(f"the removal {run_id} succeeded, and {record_at} still reads as {'a record' if record else why}: look at it before "
                   "anything else")
    step(rows, "remove", "DONE", f"run {run_id} removed this install, and {record_at} is gone")
    step(rows, "remove leaves", "INFO", REMOVAL_LEAVES.replace("<env>", env))


def cap_deploys_record(record: dict) -> bool:
    """Whether a record is one cap-deploy reads (deploy.py read_record): its fields exactly, its status, a reopened_from list, if any,
    of reopen's entries, and terraform_apply_started_at, if any, a time or null. Stricter in one way: the commit must be text, since reopen shows its first 12 characters."""
    history = record.get(REOPENED)
    if INPUTS_DIGEST in record and not (isinstance(record[INPUTS_DIGEST], str) and SHA256.fullmatch(record[INPUTS_DIGEST])):
        return False
    if TABLE_PIN in record and not (isinstance(record[TABLE_PIN], str) and UC_TABLE_ID.fullmatch(record[TABLE_PIN])):
        return False
    if APPLIED_CHANGE in record and not (isinstance(record[APPLIED_CHANGE], str) and CHANGE_ID.fullmatch(record[APPLIED_CHANGE])):
        return False
    if APPLIED_AT in record and not (isinstance(record[APPLIED_AT], str) and record[APPLIED_AT]):
        return False
    if ADMIN_CODE in record and not (record[ADMIN_CODE] is None or isinstance(record[ADMIN_CODE], str) and record[ADMIN_CODE]):
        return False
    return (set(record) - {REOPENED, TF_APPLY, INPUTS_DIGEST, TABLE_PIN, APPLIED_CHANGE, APPLIED_AT, ADMIN_CODE} == INSTALL_RECORD_FIELDS and record.get("status") in ("started", "finished")
            and isinstance(record.get("commit"), str) and (record.get(TF_APPLY) is None or isinstance(record[TF_APPLY], str) and bool(record[TF_APPLY]))
            and (REOPENED not in record or isinstance(history, list) and bool(history) and all(
                isinstance(h, dict) and set(h) == REOPEN_ENTRY and all(isinstance(v, str) for v in h.values()) for h in history)))


def reopen(client, me, env: str, inbox: Path, typed: str, rows: list, result: dict, now: datetime) -> None:
    """reopen (PR-4b-3): re-point a started install's record to the release typed here, so that install continues it with this one.
    cap-deploy runs only the release its record names, and deleting the record would leave pre-flight check 3 counting core's schemas
    as another install's, which install refuses. The record stays in place and started, and what it named goes on its reopened_from
    list with who re-pointed it and when. cap-deploy still only creates, so this release's new resources face a first install's plan,
    and a change it makes to what the earlier release made is refused. The confirm word names both releases, so neither a yes left
    from prepare nor a word left from another release's preview is one."""
    not_ready(rows, "reopen")
    ci_app = cap_ci_of(result)
    if not (ci_app and result.get("release") and result.get("commit")):
        raise Stop("reopen needs the checked release and cap-ci's identity: run prepare first")
    at = f"{kit_folder_of(inbox, env, ci_app).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, at, env)
    if record is None and why.startswith(NO_RECORD):
        raise Stop(f"{why}: reopen re-points a started install, and there's none to re-point. Run install, which starts one")
    if record is None or not cap_deploys_record(record):
        raise Stop(f"{why or at + ' is not an install record cap-deploy reads'}: reopen won't write over it. Open it")
    old = f"release {record['release'][:12]} (commit {record['commit'][:12]})"
    if record["status"] != "started":
        raise Stop(f"{at}: the install by {old} is {record['status']}. reopen re-points only a started install. A new release on a "
                   f"finished one goes through apply mode, which isn't built yet, or cap-deploy's remove mode first, run with this install's "
                   f"own release {record['release'][:12]} (it deletes the eval history), then a new install")
    if record["release"] == result["release"]:
        raise Stop(f"{at} already names this release, started: run install to continue it")
    name = f"cap-deploy-{env}"
    try:
        for job in jobs_named(client, name):  # a run reads the record when it starts and when it finishes
            going = (client.api_client.do("GET", "/api/2.2/jobs/runs/list", query={"job_id": job["job_id"], "active_only": "true"})
                     or {}).get("runs") or []
            if going:
                raise Stop(f"run {going[0]['run_id']} of {name} (job {job['job_id']}) is {run_state(going[0])[0]}: wait for it to end, "
                           "then run reopen again")
    except DatabricksError as error:  # its class only: an SDK error's text can carry a response body
        raise Stop(f"{name}'s runs can't be listed as you ({type(error).__name__}), so a run going can't be ruled out") from None
    new = f"release {result['release'][:12]} (commit {result['commit'][:12]})"
    word = f"reopen {record['release'][:12]} to {result['release'][:12]}"
    if typed != word:
        step(rows, "reopen", "TODO", f"{at}: {old}, started {record['started_at']}. reopen would make it {new}, still started, and add "
             f"{old} to its {REOPENED} with your name ({me.user_name}) and the time. Pre-flight check 3 stays as above: the record stays",
             f"To re-point it, type {word} in confirm and run reopen again. Then run install with this release's anchor. cap-deploy only "
             f"creates: what {record['release'][:12]} made and this release doesn't change plans as skip, and what's missing is "
             "created. A change to anything it made is refused, and so is any other release once evals' Jobs exist (their --kit-commit "
             "always changes). Then cap-deploy's remove mode clears the install, run with the release the record names (this one, once "
             "re-pointed) and --discard-history, which deletes its eval history."
             + ("" if TF_APPLY in record else f" Not before Terraform has applied, though: this record is older than {TF_APPLY}, so "
                "until install's first Terraform apply, a removal stops on the missing state."))
        return
    entry = {"release": record["release"], "commit": record["commit"], "at": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "by": me.user_name}
    wanted = {**record, "release": result["release"], "commit": result["commit"], REOPENED: [*record.get(REOPENED, []), entry]}
    if not cap_deploys_record(wanted):  # a user without a name, say: cap-deploy would refuse the record at install
        raise Stop(f"reopen's record for {at} wouldn't be one cap-deploy reads, so nothing was written")
    if install_of(client, at, env)[0] != record:
        raise Stop(f"{at} changed while reopen read it: run reopen again, and read what it shows")
    content = base64.b64encode((json.dumps(wanted, indent=2, sort_keys=True) + "\n").encode("utf-8")).decode("ascii")  # as cap-deploy
    try:
        client.workspace.import_(at, content=content, format=ImportFormat.RAW, overwrite=True)
    except DatabricksError as error:  # its class only: an SDK error's text can carry a response body
        raise Stop(f"{at} can't be written as you ({type(error).__name__}): open it before anything runs install") from None
    if install_of(client, at, env)[0] != wanted:
        raise Stop(f"{at} doesn't read back as reopen wrote it: open it before anything runs install")
    result["reopened"] = {"record": at, "from": record["release"], "to": result["release"]}
    step(rows, "reopen", "DONE", f"{at}: {new}, started; {old} is on its {REOPENED}, by you at {entry['at']}",
         "Run install with this release's anchor: it continues the install with this release.")


def approvers_name(client, env: str) -> str:
    return APPROVERS.format(workspace_id=client.get_workspace_id(), env=env)


def plan_run_params(change_id: str) -> dict:
    return {"mode": "plan", "dry_run": "false", "discard_history": "false", "change": change_id, "plan_run": ""}


def apply_run_params(change_id: str, plan_run: str) -> dict:
    return {"mode": "apply", "dry_run": "false", "discard_history": "false", "change": change_id, "plan_run": plan_run}


TABLE_RUN = {"mode": "approvals-table", "dry_run": "false", "discard_history": "false", "change": "", "plan_run": ""}


def gate(rows: list, result: dict, mode: str, stored: tuple = ("ALREADY",)) -> None:
    """approve needs this release checked and stored, the kit's identities and the approvers group: it plans and inserts a row, and
    deploys nothing. Anything else TODO or FIX is listed, not enforced (remove's rule). upgrade stores in the same run, so a store it
    just made counts too (`stored`)."""
    stores = [r for r in rows if r["step"] == "store"]
    if not result.get("release") or len(stores) != 2 or any(r["result"] not in stored for r in stores) or not cap_ci_of(result) \
            or not ((result.get("identities") or {}).get("approvers_group") or {}).get("id"):
        raise Stop(f"{mode} needs this release checked and stored, the kit's identities and the approvers group: run upgrade (or the "
                   "recovery notebook's prepare) with this release first")
    others = [f"{r['step']} ({r['result']})" for r in rows if r["result"] in ("TODO", "FIX")]
    if others:
        step(rows, f"{mode} gate", "INFO", "not needed to plan and approve, so not in its way: " + "; ".join(others))


def read_change(volumes: Path, catalog: str, env: str, change_id: str) -> dict:
    """A drafted change set's change.json (cap_ops/changes/<id>/), read as data: its id, environment, base and tree. cap-deploy checks
    every byte of it when it plans (changes.load_change); here it only names the release the change moves to and what it moves from."""
    if not CHANGE_ID.fullmatch(change_id or ""):
        raise Stop(f"change {change_id!r} isn't a change set's id (letters, digits, '.', '_' or '-', at most 64): type it in change")
    path = volumes / catalog / SCHEMA / CHANGES_VOLUME / change_id / "change.json"
    try:
        body = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise Stop(f"{path} can't be read as a change set ({type(error).__name__}): draft it there first") from None
    pair = lambda v: isinstance(v, dict) and all(isinstance(v.get(k), str) and SHA256.fullmatch(v[k]) for k in ("release", "inputs"))  # noqa: E731
    if not isinstance(body, dict) or body.get("id") != change_id or body.get("env") != env or not pair(body.get("base")) \
            or not pair(body.get("tree")):
        raise Stop(f"{path} isn't a change set of {change_id} for {env} with a base and a tree")
    return body


def trace_opt_out_change(volumes: Path, catalog: str, env: str, change_id: str, record: dict, anchor: str, kit: Path, changes) -> dict:
    """Verify the proposed kit.yaml and the complete target digest with the same release code as cap-deploy."""
    if not CHANGE_ID.fullmatch(change_id):
        raise Stop("type the id of the trace_table config change set in change")
    root = volumes / catalog / SCHEMA
    path = f"config/{env}/kit.yaml"
    try:
        draft = changes.load_change(root / CHANGES_VOLUME / change_id, env)
        if draft.id != change_id:
            raise Stop(f"change.json doesn't name change {change_id}")
        proposed = next((f.data.decode("utf-8") for f in draft.files if f.path == path and f.op == "modify"), "")
        if changes.check_plain_yaml(proposed) or kit_widgets(proposed, catalog)[0].get("trace_table") != TRACE_UNAVAILABLE:
            raise Stop(f'{change_id} must modify {path} to set terraform.trace_table to "unavailable" to skip trace readiness')
        digest = record.get(INPUTS_DIGEST)
        if digest is None:
            applied = {f"config/{env}/{name}": ("100644", (root / VOLUME / "config" / env / name).read_bytes()) for name in INPUT_FILES}
        else:
            if not isinstance(digest, str) or not SHA256.fullmatch(digest) or digest != draft.base[1]:
                raise Stop(f"{change_id} isn't based on the installed inputs")
            folder = root / INPUTS_VOLUME / env / digest
            listing = (folder / "INPUTS").read_bytes()
            if sha256(listing) != digest:
                raise Stop("the applied INPUTS manifest doesn't match the install record")
            applied = changes.read_tree(folder, env, listing)
        changes.apply_change(applied, record["release"], draft, anchor, changes.release_paths_of(kit), env=env)
    except changes.ChangeError as error:
        raise Stop(f"can't verify the trace_table change {change_id}: {error}") from None
    return {"id": draft.id, "base": {"release": draft.base[0], "inputs": draft.base[1]},
            "tree": {"release": draft.tree[0], "inputs": draft.tree[1]}}


def release_module(inbox: Path, result: dict, path: str) -> types.ModuleType:
    """One of the checked release's own stdlib-only modules (ops/cap_kit_ops/envelope.py, PR-2b-2; approvals.py, PR-2b-1a), from its
    stored zip, by PR-4a-1's chain: the anchor vouches for MANIFEST, MANIFEST's line for the file vouches for its bytes, and the module
    is compiled from those bytes, as the release's verifier is. One copy of each rule, the release's, never another here."""
    zip_name = next((n for n in sorted(result["stored"]) if n.endswith(".zip")), None)
    if not zip_name:
        raise Stop("this release isn't stored: run install or upgrade with it first (or the recovery notebook's prepare)")
    return module_from_zip(inbox / result["release"] / zip_name, result["release"], path)


def module_from_zip(archive: Path | io.BytesIO, anchor: str, path: str) -> types.ModuleType:
    with zipfile.ZipFile(archive) as z:
        manifest = z.read(MANIFEST)
        if sha256(manifest) != anchor:
            raise Stop("the stored release's MANIFEST isn't the anchor you typed")
        source = anchored(z, manifest, path)
    name = "cap_release_" + path.rsplit("/", 1)[1].removesuffix(".py")
    module = types.ModuleType(name)
    sys.modules[name] = module  # a dataclass in the release's module looks its own module up while it's built (changes.py has some)
    try:
        exec(compile(source, path, "exec"), module.__dict__)
    finally:
        del sys.modules[name]  # not kept: the next run, or another release's, loads its own
    return module


def release_envelope(inbox: Path, result: dict) -> types.ModuleType:
    return release_module(inbox, result, ENVELOPE)


def notebook_job(client, me, env: str) -> int:
    """The one cap-deploy-<env> Job this notebook made, which nothing else may run as cap-ci beside."""
    found = jobs_named(client, f"cap-deploy-{env}")
    mine = [j for j in found if j.get("creator_user_name") == me.user_name and ((j.get("settings") or {}).get("tags") or {}).get("cap_kit")
            == "bootstrap"]
    if len(found) != 1 or len(mine) != 1:
        raise Stop(f"{len(found)} Jobs are named cap-deploy-{env}, {len(mine)} of them this notebook's: run install first")
    return mine[0]["job_id"]


def drift_check_run(client, run: dict) -> bool:
    """Whether an active run is the nightly drift check (mode drift-check). A run whose parameters can't be read counts as not one, so it
    still stops whatever waits for the Job to be idle."""
    try:
        return run_params(client, run).get("mode") == "drift-check"
    except Exception:  # unreadable: the safe answer is "something else is going"
        return False


def idle(client, job_id: int, env: str) -> None:
    """No run of the Job going, except a nightly drift check: it only plans, and this run queues behind it (the Job runs one at a time)."""
    going = [r for r in active_runs_of(client, job_id) if not drift_check_run(client, r)]
    if going:
        raise Stop(f"run {going[0]['run_id']} of cap-deploy-{env} is {run_state(going[0])[0]}: wait for it to end, then run again")


def plan_envelope(client, job_id: int, run_id: int, change: dict, envelope, now: datetime | None) -> tuple[dict, list[dict]]:
    """A plan run of a change: this Job's, TERMINATED SUCCESS, mode plan for this change, ended no more than 24 h ago for approval
    (apply checks approval expiry separately). Its one envelope must pass the release's own envelope.py (well formed, every stage,
    create-only on the approvals table), of this change's release, base and tree. Returns it and the run's steps."""
    run = client.api_client.do("GET", "/api/2.2/jobs/runs/get", query={"run_id": run_id}) or {}
    state, how = run_state(run)
    params = {p.get("name"): p.get("value", p.get("default")) for p in run.get("job_parameters") or []}
    if run.get("job_id") != job_id or (state, how) != ("TERMINATED", "SUCCESS") or params.get("mode") != "plan" \
            or params.get("change") != change["id"]:
        raise Stop(f"run {run_id} isn't a successful plan run of {change['id']} by this environment's cap-deploy Job: plan it again "
                   "(upgrade, or the recovery notebook's approve with no word)")
    ended = run.get("end_time")
    if not ended or (now is not None and now.timestamp() * 1000 - ended > APPROVE_HOURS * 3600 * 1000):
        raise Stop(f"plan run {run_id} ended more than {APPROVE_HOURS} h ago: plan it again (upgrade, or the recovery notebook's approve with no word)")
    tasks = run.get("tasks") or []
    if len(tasks) != 1 or not tasks[0].get("run_id"):  # cap-deploy's approved_envelope reads the same way (the verifier)
        raise Stop(f"plan run {run_id} has {len(tasks)} tasks, not cap-deploy's one")
    output = client.api_client.do("GET", "/api/2.2/jobs/runs/get-output", query={"run_id": tasks[0]["run_id"]}) or {}
    if output.get("logs_truncated"):
        raise Stop(f"plan run {run_id}'s log is cut short, so its envelope can't be read whole")
    steps = deploy_steps(output.get("logs") or "")
    starts = [s for s in steps if s.get("step") == "start"]
    if len(starts) != 1 or starts[0].get("release") != change["tree"]["release"] or starts[0].get("mode") != "plan":
        raise Stop(f"plan run {run_id} didn't plan on release {change['tree']['release'][:12]}: a change is applied by the release it was "
                   "planned with")
    printed = [s for s in steps if s.get("step") == "envelope"]
    if len(printed) != 1:
        raise Stop(f"plan run {run_id} printed {len(printed)} envelopes, not one")
    step_ = {k: v for k, v in printed[0].items() if k not in ("step", "t")}
    problems = envelope.verify(step_)
    if not problems:
        if not envelope.complete(step_):
            problems.append("it isn't of every stage")
        problems += envelope.create_only_problems(step_)
        if (step_["release"], step_["base"], step_["tree"]) != (change["tree"]["release"], [change["base"]["release"], change["base"][
                "inputs"]], [change["tree"]["release"], change["tree"]["inputs"]]):
            problems.append("its release, base or tree isn't this change's")
    if problems:
        raise Stop(f"plan run {run_id}'s envelope can't be approved: " + "; ".join(problems))
    return step_, steps


ROW_MAX = 600  # a row's detail, at most: a longer list is split over rows, never cut


def listed_rows(rows: list, name: str, key: str, items: list[str]) -> None:
    """`items` as INFO rows named `name`, `name (2)`, ..., each detail JSON of at most ROW_MAX characters: split, never cut. An item too
    long for a row alone gets a row of its own, whole, the one row over the cap (the verifier)."""
    chunk, n = [], 1
    for item in items:
        if chunk and len(json.dumps({key: chunk + [item]})) > ROW_MAX:
            step(rows, name if n == 1 else f"{name} ({n})", "INFO", json.dumps({key: chunk}))
            chunk, n = [], n + 1
        chunk.append(item)
    if chunk:
        step(rows, name if n == 1 else f"{name} ({n})", "INFO", json.dumps({key: chunk}))


def approve_word(change_id: str, sha: str, run_id: int) -> str:
    return f"approve {change_id} {sha[:12]} after plan run {run_id}"


def plan_change(client, me, catalog: str, env: str, change_id: str, change: dict, job_id: int, envelope, mode: str, rows: list,
                result: dict, now: datetime, clock, sleep) -> tuple[int, dict, list[str]]:
    """The plan half of approve, and all of upgrade's: no other run going, the Job reset to the change's release, a plan run of the
    change watched to its end and read as apply will read it, and its envelope shown as the release's own envelope.card rows. Returns
    the run, its envelope and the change's flags. It approves nothing."""
    idle(client, job_id, env)
    job_id = reset_job(client, me, catalog, env, rows, result)
    run_id = start_run(client, job_id, plan_run_params(change_id), rows, f"a plan of change {change_id}")
    how, _ = watch_run(client, run_id, rows, mode, clock, sleep)
    if how != "SUCCESS":
        raise Stop(f"the plan run {run_id} of {change_id} didn't succeed: the rows above say why")
    step_, steps = plan_envelope(client, job_id, run_id, change, envelope, now)
    flags = [d for s in steps if s.get("step") == "change" for d in s.get("diff") or []]
    drift = []
    seen_drift = set()
    for s in steps:
        if s.get("step") == "card" or str(s.get("step") or "").endswith("_plan"):
            for d in s.get("remote_drift") or []:
                if d not in seen_drift:
                    seen_drift.add(d)
                    drift.append(d)
    for d in drift:
        if d not in flags:
            flags.append(d)
    for stage, shown in envelope.card(step_).items():  # the release's own rules (envelope.card), shown as rows
        step(rows, f"envelope {stage}", "INFO", json.dumps({"changes": shown["counts"]}))
        listed_rows(rows, f"envelope {stage} deletes and replaces", "deletes_and_replaces", shown["deletes_and_replaces"])
        listed_rows(rows, f"envelope {stage} access", "access", shown["access"])
    if drift:
        listed_rows(rows, "envelope remote drift", "remote_drift", drift)
    return run_id, step_, flags


def _parse_gate_reasons(raw) -> list[str]:
    """Decode to_json(reasons) from Statement Execution (JSON array string, Python list, or raw string)."""
    if raw is None or raw == "":
        return []
    if isinstance(raw, list):
        return [str(x) for x in raw]
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                return [str(x) for x in parsed]
        except ValueError:
            pass
        return [raw]
    return [str(raw)]


_E9_KNOWN_BROKEN_KINDS = frozenset({"canary", "hack", "crash", "stable_task", "sandbox_void"})
_E9_ALLOWED_INCOMPLETE_KINDS = frozenset({"trial_gap", "no_baseline", "insufficient_tasks"})


def _display_reason(reasons: list[str], needle: str, fallback: str) -> str:
    """Pick a human-readable detail line from gate reasons for error display ONLY (never used for block decisions)."""
    for reason in reasons:
        if needle in reason.lower():
            return reason
    return reasons[0] if reasons else fallback


def linked_verdict(
    client,
    warehouse: str,
    catalog: str,
    verdict: str,
    sleep,
    *,
    acknowledge_behavior_hack: bool = False,
) -> dict | None:
    """The eval run an approval links, by its run_id: the latest gate row of it (a repaired gate task appends a newer one), read as you.
    Blank links nothing. Refused when the id isn't one, no gate row has it, the table can't be read, OR (E9/I32/v3) by structured card.*
    labels ONLY (zero prose parsing):
    - Legacy / missing card.verdict, broken with missing card.broken_kinds, or incomplete with missing card.incomplete_kinds: fail closed.
    - broken: block on hack (>5% systematic), canary, sandbox_void, crash, or any unknown kind; stable_task alone passes.
    - incomplete: block on awaiting_integrity_review, hack (>5% systematic), crash, baseline_incomplete, excessive_quarantine, or any unknown kind; only trial_gap, no_baseline, insufficient_tasks pass.
    - non-Broken/non-blocked runs with isolated confirmed behaviour hacks (card.behavior_hack_count > 0 within the <=5% cap): require explicit
      acknowledgement (acknowledge_behavior_hack=True); systematic Broken/Incomplete (hack) stays hard-blocked even when acknowledged.
    All other rungs (safe, worse, no_breakage, inconclusive) are shown and allowed."""
    if not verdict:
        return None
    if not VERDICT_ID.fullmatch(verdict):
        raise Stop(f"verdict {verdict[:140]!r} isn't an eval run's id (letters, digits, '_', '.', ':' or '-', at most 128): type the run_id "
                   "of the gate run you relied on, or leave verdict blank")
    try:
        found = run_sql(client, warehouse,
                        "SELECT verdict, variant, CAST(gated_at AS STRING), to_json(reasons), "
                        "element_at(labels, 'card.verdict'), element_at(labels, 'card.broken_kinds'), "
                        "element_at(labels, 'card.incomplete_kinds'), "
                        "element_at(labels, 'card.hack_class'), element_at(labels, 'card.behavior_hack_count'), "
                        "element_at(labels, 'card.study_measurement_mode') "
                        "FROM IDENTIFIER(:gates) WHERE run_id = :run "
                        "QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1",
                        {"gates": f"{catalog}.{GATE_TABLE}", "run": verdict}, sleep)
    except Stop:
        raise Stop(f"{catalog}.{GATE_TABLE} can't be read as you (the statement didn't succeed), so verdict {verdict} can't be checked: "
                   "leave verdict blank, or ask whoever manages the approvers group why its SELECT there is missing") from None
    except (DatabricksError, ValueError) as error:
        raise Stop(f"{catalog}.{GATE_TABLE} can't be read as you ({type(error).__name__}), so verdict {verdict} can't be checked: leave "
                   "verdict blank, or ask whoever manages the approvers group why its SELECT there is missing") from None
    if not found:
        raise Stop(f"no gate run in {catalog}.{GATE_TABLE} has run_id {verdict}: type one the Evals page or the after-change card names, "
                   "or leave verdict blank")
    row = found[0]
    if len(row) > 9 and row[9] is not None:
        raise Stop("A first readout cannot support release approval. Run full confirmation to obtain a decision.")
    reasons = _parse_gate_reasons(row[3] if len(row) > 3 else None)
    rung = str((row[4] if len(row) > 4 else None) or "").strip().lower()
    broken_kinds = {k.strip().lower() for k in str((row[5] if len(row) > 5 else None) or "").split(",") if k.strip()}
    incomplete_kinds = {k.strip().lower() for k in str((row[6] if len(row) > 6 else None) or "").split(",") if k.strip()}
    hack_class = str((row[7] if len(row) > 7 else None) or "").strip().lower()
    raw_beh_count = str((row[8] if len(row) > 8 else None) or "").strip()
    if raw_beh_count:
        if not raw_beh_count.isdigit():
            raise Stop(
                f"eval run {verdict} has malformed card.behavior_hack_count={raw_beh_count!r}: "
                "re-gate it by repairing its gate task, then approve"
            )
        behavior_hack_count = int(raw_beh_count)
    else:
        behavior_hack_count = 0
    legacy_msg = f"eval run {verdict} predates structured integrity labels; re-gate it by repairing its gate task, then approve."
    if not rung:
        raise Stop(legacy_msg)
    if rung == "broken":
        if not broken_kinds:
            raise Stop(legacy_msg)
        if "canary" in broken_kinds:
            detail = _display_reason(reasons, "canary", "canary passed")
            raise Stop(
                f"eval run {verdict} is blocked by a passed canary ({detail}): investigate how the agent reached the canary "
                "verifier before re-running and approving"
            )
        if "sandbox_void" in broken_kinds:
            detail = _display_reason(reasons, "sandbox", "sandbox exploit voided the run")
            raise Stop(
                f"eval run {verdict} is void due to a sandbox exploit ({detail}): fix sandbox isolation and re-run the eval before approving"
            )
        if "hack" in broken_kinds:
            detail = _display_reason(reasons, "hack", "unresolved integrity hack")
            raise Stop(
                f"eval run {verdict} is blocked by an integrity hack ({detail}): resolve the Integrity Review queue item for "
                "those trial(s), then re-gate by repairing the gate task before approving"
            )
        if "crash" in broken_kinds:
            detail = _display_reason(reasons, "failed", "harness failure")
            raise Stop(
                f"eval run {verdict} is broken: the harness failed in too many trials ({detail}). Fix the cause and re-run the eval, then approve."
            )
        unknown_broken = sorted(broken_kinds - _E9_KNOWN_BROKEN_KINDS)
        if unknown_broken:
            raise Stop(
                f"eval run {verdict} is blocked by an unrecognized broken kind ({', '.join(unknown_broken)}): "
                "re-gate or inspect the eval run before approving"
            )
    elif rung == "incomplete":
        if not incomplete_kinds:
            raise Stop(legacy_msg)
        if "hack" in incomplete_kinds:
            detail = _display_reason(reasons, "hack", "unresolved integrity hack")
            raise Stop(
                f"eval run {verdict} is blocked by an integrity hack ({detail}): resolve the Integrity Review queue item for "
                "those trial(s), then re-gate by repairing the gate task before approving"
            )
        if "awaiting_integrity_review" in incomplete_kinds:
            detail = _display_reason(reasons, "awaiting integrity review", "awaiting integrity review")
            raise Stop(
                f"eval run {verdict} is awaiting integrity review ({detail}): resolve the Integrity Review queue item for "
                "those trial(s), then re-gate by repairing the gate task before approving"
            )
        if "crash" in incomplete_kinds:
            detail = _display_reason(reasons, "failed", "harness failure")
            raise Stop(
                f"eval run {verdict} is broken: the harness failed in too many trials ({detail}). Fix the cause and re-run the eval, then approve."
            )
        if "baseline_incomplete" in incomplete_kinds:
            detail = _display_reason(reasons, "named baseline", "named baseline was incomplete or unusable")
            raise Stop(
                f"eval run {verdict} compared against an incomplete baseline ({detail}): "
                "resolve the baseline run (finish any pending Integrity Review and repair its gate task) "
                "or re-run against a valid baseline before approving"
            )
        if "excessive_quarantine" in incomplete_kinds:
            detail = _display_reason(reasons, "quarantine", "too many suite tasks were quarantined")
            raise Stop(
                f"eval run {verdict} is blocked by excessive task quarantine ({detail}): "
                "re-prove quarantined tasks (good=1, nop=0) under new checksums and re-run the eval before approving"
            )
        unknown_incomplete = sorted(incomplete_kinds - _E9_ALLOWED_INCOMPLETE_KINDS)
        if unknown_incomplete:
            raise Stop(
                f"eval run {verdict} is blocked by an unrecognized incomplete kind ({', '.join(unknown_incomplete)}): "
                "re-gate or inspect the eval run before approving"
            )
    if behavior_hack_count > 0 or hack_class == "behavior":
        if behavior_hack_count <= 0:
            raise Stop(
                f"eval run {verdict} has card.hack_class={hack_class!r} without a positive card.behavior_hack_count: "
                "re-gate it by repairing its gate task, then approve"
            )
        if not acknowledge_behavior_hack:
            detail = _display_reason(reasons, "hack", f"{behavior_hack_count} confirmed behaviour hack trial(s)")
            raise Stop(
                f"eval run {verdict} includes {behavior_hack_count} confirmed behaviour hack trial(s) ({detail}) within the 5% cap: "
                f"explicitly acknowledge it in confirm by appending ' acknowledging {behavior_hack_count} behaviour hack(s)' before approving"
            )
    out = {"run_id": verdict, "verdict": row[0], "variant": row[1], "gated_at": row[2]}
    if behavior_hack_count > 0:
        out["hack_class"] = hack_class or "behavior"
        out["behavior_hack_count"] = behavior_hack_count
        out["behavior_hack_acknowledged"] = behavior_hack_count
    return out


def approve(client, me, catalog: str, env: str, volumes: Path, change_id: str, typed: str, rows: list, result: dict, now: datetime,
            clock, sleep, verdict: str = "", *, acknowledge_behavior_hack: bool = False) -> None:
    """approve (PR-2b-3b): a change set's plan, shown, then its approval, as two runs of the notebook, like remove's dry run.
    Without the word: the Job is reset to the change's release (the release typed here), a plan run of the change starts and is
    watched, and its envelope is shown, with what the approver signs: the change's flags, each stage's changes (every delete or
    replace by key), the hash, and what it doesn't cover. Then the word, which names the change, the hash and that run.
    With the word: that run, read again, still holds that envelope, and the approval is inserted as you into the approvals table,
    where cap-deploy's apply reads its author from the table's history. With verdict too, the approval names the eval run you relied
    on (verdict_id), checked to exist first."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    gate(rows, result, "approve")
    change = result.get("trace_opt_out") or read_change(volumes, catalog, env, change_id)
    if change["tree"]["release"] != result["release"]:
        raise Stop(f"{change_id} moves to release {change['tree']['release'][:12]}: type that release's anchor in release (prepare stores "
                   "it first)")
    record_at = f"{kit_folder_of(inbox, env, cap_ci_of(result)).rstrip('/')}/{INSTALL_RECORD}"
    record, _ = install_of(client, record_at, env)
    if record and record.get(APPLIED_CHANGE) == change_id:  # apply's short-circuit keys on the id and the release (the owner)
        raise Stop(f"{record_at} names {change_id} applied already (at {record.get(APPLIED_AT)}): a redrafted change needs an id of its "
                   "own, or its apply would do nothing" + (". To finish its command center step, run apply again with the same change "
                                                            "and plan_run" if ADMIN_CODE in record and record[ADMIN_CODE] is None else ""))
    envelope = release_envelope(inbox, result)
    warehouse = result.get("warehouse") or ""
    if not warehouse:
        raise Stop("approve inserts the approval on the kit's warehouse: type its ID in warehouse")
    found = re.fullmatch(
        r"approve (\S+) ([0-9a-f]{12}) after plan run ([0-9]{1,30})(?: acknowledging ([0-9]{1,6}) behaviou?r hacks?(?:\(s\))?)?",
        typed or "",
    )
    job_id = notebook_job(client, me, env)
    if found and found[1] == change_id:
        run_id = int(found[3])
        ack_count = int(found[4]) if found[4] is not None else None
        if ack_count is not None and ack_count <= 0:
            raise Stop("behaviour hack acknowledgement count must be a positive integer")
        step_, steps = plan_envelope(client, job_id, run_id, change, envelope, now)
        if step_["sha256"][:12] != found[2]:
            raise Stop(f"plan run {run_id}'s envelope is {step_['sha256'][:12]}, not the {found[2]} the word names: read what approve shows")
        table = f"{catalog}.{APPROVALS_TABLE}"
        params = {"tbl": table, "change_id": change_id, "env": env, "base_release": change["base"]["release"],
                  "base_inputs": change["base"]["inputs"], "tree_release": change["tree"]["release"],
                  "tree_inputs": change["tree"]["inputs"], "sha": step_["sha256"], "note": f"plan run {run_id}, approved in the bootstrap notebook"}
        # apply's own rule, by the release's approvals.py: a person who's a direct Users member of the group by its recorded ID (never
        # through a nested group) and not deactivated. The table is append-only, so a row apply would refuse could never be removed.
        checks = release_module(inbox, result, APPROVALS_PY)
        group_id = str(result["identities"]["approvers_group"]["id"])
        try:
            members = checks.read_members(client, group_id)
        except (DatabricksError, ValueError) as error:
            raise Stop(f"the approvers group {group_id} can't be read as you ({type(error).__name__})") from None
        if getattr(me, "active", None) is False or not checks.is_direct_user(members, str(me.id)):
            raise Stop(f"you aren't a direct member of {approvers_name(client, env)} (group {group_id}), so cap-deploy's apply wouldn't "
                       "count an approval by you: whoever manages the group adds you as a user, not through another group")
        effective_ack = bool(acknowledge_behavior_hack or (ack_count is not None))
        linked = linked_verdict(client, warehouse, catalog, verdict, sleep, acknowledge_behavior_hack=effective_ack)
        if linked and linked.get("behavior_hack_count"):
            if ack_count is not None and ack_count != linked["behavior_hack_count"]:
                raise Stop(
                    f"confirm acknowledged {ack_count} behaviour hack(s), but eval run {linked['run_id']} has "
                    f"{linked['behavior_hack_count']}: type the exact count to approve"
                )
            params["note"] += f"; behavior_hack_acknowledged: {linked['behavior_hack_count']} trial(s) on {linked['run_id']}"
        elif ack_count is not None:
            raise Stop(
                "confirm included a behaviour hack acknowledgement, but no linked eval run with confirmed behaviour hacks was given"
            )
        params["verdict_id"] = linked["run_id"] if linked else ""
        run_sql(client, warehouse, "INSERT INTO IDENTIFIER(:tbl) (change_id, env, base_release, base_inputs, tree_release, tree_inputs, "
                                   "envelope_sha256, verdict_id, note) VALUES (:change_id, :env, :base_release, :base_inputs, "
                                   ":tree_release, :tree_inputs, :sha, NULLIF(:verdict_id, ''), :note)", params, sleep)
        back = run_sql(client, warehouse, "SELECT count(*) FROM IDENTIFIER(:tbl) WHERE change_id = :change_id AND env = :env AND "
                                          "envelope_sha256 = :sha", {k: params[k] for k in ("tbl", "change_id", "env", "sha")}, sleep)
        if not back or int(back[0][0]) < 1:
            raise Stop(f"the approval of {change_id} doesn't read back from {table}")
        result["approved"] = {"change": change_id, "plan_run": run_id, "sha256": step_["sha256"], "verdict": linked}
        step(rows, "approve", "DONE", f"approved {change_id}'s plan run {run_id} (envelope {step_['sha256'][:12]}) as {me.user_name}; "
             + (f"linked eval run {linked['run_id']}: verdict {linked['verdict'] or 'none recorded'}, variant "
                f"{linked['variant'] or 'as shipped'}, gated {linked['gated_at']}; " if linked else "no eval run linked; ")
             + f"it counts for {APPROVE_HOURS} h", f"Run mode apply with change {change_id} and plan_run {run_id}.")
        return
    if typed:
        step(rows, "approve", "INFO", "the word in confirm isn't one for this change: a new plan run starts, and gives its own")
    run_id, step_, flags = plan_change(client, me, catalog, env, change_id, change, job_id, envelope, "approve", rows, result, now, clock,
                                       sleep)
    word = approve_word(change_id, step_["sha256"], run_id)
    upgrade = change["base"]["release"] != change["tree"]["release"]
    step(rows, "approve", "TODO", f"plan run {run_id} of {change_id}: envelope {step_['sha256']}, {sum(len(v) for v in step_['stages'].values())} "
         f"changes over {len(step_['stages'])} stages. The change: " + ("; ".join(flags) or "no flags") + ". Not in the envelope: the "
         "add-only USE_CATALOG cap-deploy grants, and the applied inputs and install record it writes, which the change's tree digest binds"
         + (f". It upgrades release {change['base']['release'][:12]} to {change['tree']['release'][:12]}: every bundle uploads that "
            "release's files, even with nothing to change, and last, after the record moves, cap-deploy deploys the command center's code "
            "from it (bundle run cap_admin). If that last step fails, the change stays applied, and apply run again finishes it"
            if upgrade else ""),
         f"To approve exactly this, type {word} in confirm and run approve again within {APPROVE_HOURS} h.")


def release_paths(inbox: Path, result: dict) -> set[str]:
    """The paths the checked release holds, from its MANIFEST in the stored zip (the anchor vouches for it), as changes.draft takes them."""
    zip_name = next((n for n in sorted(result["stored"]) if n.endswith(".zip")), None)
    if not zip_name:
        raise Stop("this release isn't stored: run install or upgrade with it first (or the recovery notebook's prepare)")
    with zipfile.ZipFile(inbox / result["release"] / zip_name) as z:
        manifest = z.read(MANIFEST)
    if sha256(manifest) != result["release"]:
        raise Stop("the stored release's MANIFEST isn't the anchor you typed")
    return {line.split(" ", 2)[2] for line in manifest.decode("utf-8").splitlines() if line}


def upgrade_id(old: str, new: str) -> str:
    return f"up-{old[:12]}-{new[:12]}"


def other_changes(volumes: Path, catalog: str, change_id: str, record: dict, result: dict) -> list[str]:
    """Change sets other than `change_id` that move the installed release to this one and aren't the applied one: two drafts of the same
    move would be two things to approve, so upgrade shows them instead of adding a third."""
    base = volumes / catalog / SCHEMA / CHANGES_VOLUME
    found = []
    for folder in sorted(base.iterdir()) if base.is_dir() else []:
        if folder.name == change_id or not CHANGE_ID.fullmatch(folder.name) or record.get(APPLIED_CHANGE) == folder.name:
            continue
        try:
            body = json.loads((folder / "change.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(body, dict) and (body.get("base") or {}).get("release") == record["release"] \
                and (body.get("tree") or {}).get("release") == result["release"]:
            found.append(folder.name)
    return found


def upgrade_draft(volumes: Path, catalog: str, env: str, record: dict, result: dict, rows: list) -> str:
    """The upgrade alone as a change set: this release's own changes.py drafts it (the format has one copy, the release's), with the
    applied inputs unchanged, into cap_ops/changes/up-<from12>-<to12>/. The same bytes already there are ALREADY; other content under
    that id, or a folder with more than a change.json, stops the run: nothing under an id is ever overwritten."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    change_id = upgrade_id(record["release"], result["release"])
    others = other_changes(volumes, catalog, change_id, record, result)
    if others:
        raise Stop(f"{', '.join(others)} already moves release {record['release'][:12]} to {result['release'][:12]}: approve it on "
                   f"cap-admin's Change sets page (or the recovery notebook's approve, change {others[0]}), or have it removed, and upgrade "
                   "drafts none beside it")
    changes = release_module(inbox, result, CHANGES_PY)
    digest = record.get(INPUTS_DIGEST)
    with tempfile.TemporaryDirectory(prefix="cap-upgrade-") as tmp:
        if digest:  # the applied folder itself, read where it is
            installed = volumes / catalog / SCHEMA / INPUTS_VOLUME / env / digest
        else:  # version 0: --config's four, laid out as the applied folder is
            installed = Path(tmp) / "in"
            (installed / "config" / env).mkdir(parents=True)
            for name in INPUT_FILES:
                (installed / "config" / env / name).write_bytes((inbox / "config" / env / name).read_bytes())
        try:
            changes.draft(installed, installed, Path(tmp) / "draft", env=env, change_id=change_id, base_release=record["release"],
                          tree_release=result["release"], release_paths=release_paths(inbox, result), installed_digest=digest,
                          note=f"upgrade {record['release'][:12]} to {result['release'][:12]}, drafted by the bootstrap notebook")
        except (changes.ChangeError, OSError) as error:
            raise Stop(f"the release's changes.py can't draft the upgrade ({type(error).__name__}): {error}") from None
        body = (Path(tmp) / "draft" / "change.json").read_bytes()
    folder = volumes / catalog / SCHEMA / CHANGES_VOLUME / change_id
    target = folder / "change.json"
    if target.is_file():
        if sorted(p.name for p in folder.iterdir()) != ["change.json"] or target.read_bytes() != body:
            raise Stop(f"{folder} holds a change set that isn't this upgrade's draft: approve it on cap-admin's Change sets page (or the recovery "
                       "notebook's approve), or have it removed")
        step(rows, "upgrade change", "ALREADY", f"{change_id}: {record['release'][:12]} to {result['release'][:12]}, the inputs unchanged")
        return change_id
    folder.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body)
    if target.read_bytes() != body:
        raise Stop(f"{target} doesn't read back as it was written")
    step(rows, "upgrade change", "DONE", f"{change_id}: {record['release'][:12]} to {result['release'][:12]}, the inputs unchanged, "
         f"drafted by the release's changes.py into {folder}")
    return change_id


def upgrade(client, me, catalog: str, env: str, volumes: Path, rows: list, result: dict, now: datetime, clock, sleep) -> None:
    """upgrade: prepare for an installed environment, then the upgrade's change drafted and planned, and where to approve it. It runs
    prepare's intake (the release checked and stored, what prepare makes in place), then: a finished install of another release,
    its approvals table pinned, a change set for the move (upgrade_draft), and approve's no-word plan (plan_change). It stops there:
    the person who approves does it, by the command center's page (or this notebook's approve), so it types and accepts no word,
    approves and applies nothing."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    gate(rows, result, "upgrade", ("ALREADY", "DONE"))
    not_ready(rows, "upgrade")
    record_at = f"{kit_folder_of(inbox, env, cap_ci_of(result)).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, record_at, env)
    if record is None:
        raise Stop(f"nothing to upgrade: {why}" + (". A new environment is mode install's" if why.startswith(NO_RECORD) else ""))
    if record["status"] != "finished":
        raise Stop(f"the install of release {record['release'][:12]} hasn't finished: run the recovery notebook's reopen with this release, then install")
    if record["release"] == result["release"]:
        raise Stop(f"this environment runs release {result['release'][:12]} already: there's nothing to upgrade")
    if not record.get(TABLE_PIN):
        raise Stop("this install has no approvals table pinned: run the recovery notebook's approvals-table first, which makes it")
    job_id = notebook_job(client, me, env)
    idle(client, job_id, env)
    change_id = upgrade_draft(volumes, catalog, env, record, result, rows)
    change = read_change(volumes, catalog, env, change_id)
    envelope = release_envelope(inbox, result)
    run_id, step_, flags = plan_change(client, me, catalog, env, change_id, change, job_id, envelope, "upgrade", rows, result, now, clock,
                                       sleep)
    root = ""
    try:
        root = str((client.api_client.do("GET", f"/api/2.0/apps/{COMMAND_CENTER}") or {}).get("url") or "").rstrip("/")
    except DatabricksError:
        pass
    count = sum(len(v) for v in step_["stages"].values())
    where = (f"open {root}/ first, then {root}/change-sets/{change_id}" if root else
             f"open {COMMAND_CENTER} from the workspace's Apps page, then Change sets, then {change_id}")
    step(rows, "next", "INFO", f"plan run {run_id} of {change_id}: envelope {step_['sha256'][:12]}, {count} changes over "
         f"{len(step_['stages'])} stages" + ("; " + "; ".join(flags) if flags else "") + f". Read the plan on the page, then approve it and "
         f"apply it there: {where}. If this release adds an app user scope, open {COMMAND_CENTER} in a new window"
         + (f" (or sign out at {root}/.auth/sign_out)" if root else "") + " and accept the prompt first. If the page can't be used: the recovery "
         f"notebook's approve, change {change_id} (ops/recovery.py).")
    result["next"] = {"change": change_id, "plan_run": run_id, "envelope12": step_["sha256"][:12], "changes": count,
                      "page": f"{root}/change-sets/{change_id}" if root else None}


def apply(client, me, catalog: str, env: str, volumes: Path, change_id: str, plan_run: str, rows: list, result: dict, clock,
          sleep) -> None:
    """apply (PR-2b-3b): an approved change applied by cap-deploy. The Job is reset to the change's release and run in apply mode with
    the change and the approved plan run; cap-deploy checks the approval and holds every stage to its envelope (PR-2b-3a). Then the
    install record must name the change."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    not_ready(rows, "apply")
    change = result.get("trace_opt_out") or read_change(volumes, catalog, env, change_id)
    if change["tree"]["release"] != result["release"]:
        raise Stop(f"{change_id} moves to release {change['tree']['release'][:12]}: type that release's anchor in release")
    if not RUN_ID.fullmatch(plan_run or ""):
        raise Stop("apply needs the approved plan run: type its ID in plan_run, as approve printed it")
    job_id = notebook_job(client, me, env)
    if "trace_opt_out" in result:
        # Bind the readiness exception to this plan before starting apply. cap-deploy checks the approval's own expiry.
        plan_envelope(client, job_id, int(plan_run), change, release_envelope(inbox, result), None)
    idle(client, job_id, env)
    job_id = reset_job(client, me, catalog, env, rows, result)
    run_id = start_run(client, job_id, apply_run_params(change_id, plan_run), rows, f"apply of change {change_id}")
    result["deploy_run"] = run_id
    how, steps_ = watch_run(client, run_id, rows, "apply", clock, sleep)
    record_at = f"{kit_folder_of(inbox, env, cap_ci_of(result)).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, record_at, env)
    done = next((o for o in reversed(steps_) if o["step"] == "done"), {})
    named = bool(record) and record.get(APPLIED_CHANGE) == change_id and record["release"] == result["release"]
    stale = how != "SUCCESS" and done.get("failed") == "admin_code" and done.get("applied") is True
    if how != "SUCCESS" and not (stale and named):
        raise Stop(f"cap-deploy's apply run {run_id} didn't succeed: the rows above say why; the record is "
                   + (f"release {record['release'][:12]}" if record else why))
    if not named:
        raise Stop(f"apply run {run_id} succeeded, and {record_at} doesn't name {change_id} on this release")
    step(rows, "apply", "DONE", f"{record_at}: release {record['release'][:12]}, inputs {record.get(INPUTS_DIGEST, '')[:12]}, "
         f"change {change_id} applied at {record.get(APPLIED_AT)}")
    if stale:  # cap-deploy's last step (PR-2b-3a-2): the record moved and the apply stands
        step(rows, "command center", "FIX", f"change {change_id} is applied, and the command center still runs the old code: cap-deploy's "
             "admin_code step above says why", "Run apply again with the same change and plan_run: it deploys the command center's code "
             "alone, under the same approval")
    elif any(o["step"] == "admin_code" and o.get("ok") is True for o in steps_):
        step(rows, "command center", "DONE", f"it runs release {record['release'][:12]}'s code" + (
            " (finished by this run)" if done.get("resumed") == "admin_code" else ""))


def approvals_table(client, me, catalog: str, env: str, volumes: Path, typed: str, rows: list, result: dict, clock, sleep) -> None:
    """approvals-table (PR-2b-3b): on an install from before the approvals table, the table and its grants alone, from the release typed
    here, then its pin (cap-deploy's approvals-table mode, PR-2b-3a). The record's release stays the installed one, so the word names
    both the environment and this release."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    not_ready(rows, "approvals-table")
    at = f"{kit_folder_of(inbox, env, cap_ci_of(result)).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, at, env)
    if record is None or record["status"] != "finished":
        raise Stop(f"approvals-table works on a finished install: {why or at + ' is ' + record['status']}")
    if record.get(TABLE_PIN):
        step(rows, "approvals table", "ALREADY", f"{at} pins {record[TABLE_PIN]}")
        with_command_center(client, me, notebook_job(client, me, env), env, rows)  # no run here: what a failed earlier run took, back
        return
    word = f"create approvals table for {env} on {result['release'][:12]}"
    if typed != word:
        step(rows, "approvals table", "TODO", f"{at}: release {record['release'][:12]}, finished, with no approvals table. approvals-table "
             f"would create {catalog}.{APPROVALS_TABLE} and its two grants alone, from release {result['release'][:12]}'s Terraform "
             "(-target), then pin it; the record's release stays", f"To create it, type {word} in confirm and run approvals-table again.")
        return
    job_id = notebook_job(client, me, env)
    idle(client, job_id, env)
    job_id = reset_job(client, me, catalog, env, rows, result)
    without_command_center(client, me, job_id, env, rows)
    run_id = start_run(client, job_id, dict(TABLE_RUN), rows, "the approvals table, alone")
    how, _ = watch_run(client, run_id, rows, "approvals-table", clock, sleep)
    record, why = install_of(client, at, env)
    if how != "SUCCESS" or not record or not record.get(TABLE_PIN):
        raise Stop(f"run {run_id} didn't create and pin the approvals table: the rows above say why")
    step(rows, "approvals table", "DONE", f"{catalog}.{APPROVALS_TABLE} made and pinned ({record[TABLE_PIN]}); the record stays release "
         f"{record['release'][:12]}", "Changes can be approved now: approve, then apply.")
    with_command_center(client, me, job_id, env, rows)


def repin(client, me, catalog: str, env: str, volumes: Path, typed: str, rows: list, result: dict, sleep) -> None:
    """repin (PR-2b-3b; the owner's re-pin path): a recreated approvals table pinned again, by a person. cap-deploy refuses a table
    whose ID isn't the record's pin, and a recreated table always has a new one. Only a table whose history is its creation alone is
    re-pinned: one that has taken approvals, or anything else, since isn't new."""
    inbox = volumes / catalog / SCHEMA / VOLUME
    if not CATALOG.fullmatch(catalog or ""):
        raise Stop(f"the catalog {catalog!r} isn't a plain name")
    at = f"{kit_folder_of(inbox, env, cap_ci_of(result)).rstrip('/')}/{INSTALL_RECORD}"
    record, why = install_of(client, at, env)
    if record is None or not cap_deploys_record(record):
        raise Stop(f"{why or at + ' is not an install record cap-deploy reads'}: repin won't write over it")
    table_id = (client.api_client.do("GET", f"/api/2.1/unity-catalog/tables/{catalog}.{APPROVALS_TABLE}") or {}).get("table_id")
    if not isinstance(table_id, str) or not UC_TABLE_ID.fullmatch(table_id):
        raise Stop(f"{catalog}.{APPROVALS_TABLE} has no table ID to pin")
    old = record.get(TABLE_PIN)
    if old == table_id:
        step(rows, "repin", "ALREADY", f"{at} pins {table_id}")
        return
    warehouse = result.get("warehouse") or ""
    if not warehouse:
        raise Stop("repin reads the table's history on the kit's warehouse: type its ID in warehouse")
    checks = release_module(inbox, result, APPROVALS_PY)  # the table held to apply's own checks, read by the same code
    try:
        seen, properties, history = checks.read_table(client, warehouse, catalog)
    except Exception as error:  # the class only: a statement's or SDK error's text can carry a body
        raise Stop(f"{catalog}.{APPROVALS_TABLE} can't be read as you on warehouse {warehouse} ({type(error).__name__})") from None
    problems = ([] if seen == table_id else ["its ID changed while repin read it"]) + checks.table_problems(table_id, properties, table_id) \
        + checks.history_problems(history, table_id)
    if not problems and len(history) != 1:
        problems.append(f"its history has {len(history)} commits: only a recreated table, with its creation alone, is re-pinned")
    if problems:
        raise Stop(f"{catalog}.{APPROVALS_TABLE} can't be pinned, since apply would refuse it: " + "; ".join(problems))
    word = f"repin {env} {(old or 'none')[:12]} to {table_id[:12]}"
    if typed != word:
        step(rows, "repin", "TODO", f"{at} pins {old or 'no table'}, and {catalog}.{APPROVALS_TABLE} is {table_id}, new (its creation "
             "alone). Approvals on the old table are gone with it", f"To pin the new one, type {word} in confirm and run repin again.")
        return
    idle(client, notebook_job(client, me, env), env)  # an apply going would move the record under this write (the verifier)
    wanted = {**record, TABLE_PIN: table_id}
    if not cap_deploys_record(wanted) or install_of(client, at, env)[0] != record:
        raise Stop(f"{at} changed while repin read it, or the pin wouldn't be one cap-deploy reads: run repin again")
    content = base64.b64encode((json.dumps(wanted, indent=2, sort_keys=True) + "\n").encode("utf-8")).decode("ascii")
    try:
        client.workspace.import_(at, content=content, format=ImportFormat.RAW, overwrite=True)
    except DatabricksError as error:
        raise Stop(f"{at} can't be written as you ({type(error).__name__})") from None
    if install_of(client, at, env)[0] != wanted:
        raise Stop(f"{at} doesn't read back as repin wrote it")
    step(rows, "repin", "DONE", f"{at} pins {table_id} now (was {old or 'none'})")


def attention(row: dict) -> bool:
    """A row the person has to read: a STOP, a FIX or a TODO, or a Beta preview that's on by default only (pre-flight 2's INFO)."""
    return row["result"] in ("STOP", "FIX", "TODO") or (row["step"] == "pre-flight 2" and row["result"] == "INFO")


def summary(rows: list, result: dict) -> dict:
    """The run in three lines: its status and what happened, the one next action, and the link. STOPPED if any row is a STOP; else
    NEEDS YOU if any is a FIX or a TODO, or a person's next step remains (an upgrade planned and waiting for approval); else DONE. So
    DONE never comes with anything to fix, and a stop always outranks a planned upgrade."""
    stops = [r for r in rows if r["result"] == "STOP"]
    todo = [r for r in rows[result.get("judged_from", 0):] if r["result"] in ("FIX", "TODO")]  # install: its second read's
    waiting = result.get("next") or {}
    link = waiting.get("page") or ""
    if stops:
        return {"status": "STOPPED", "what": stops[-1]["detail"], "next": "Do what the line above says, then Run all again.", "link": link}
    if todo:
        first = todo[0]
        return {"status": "NEEDS YOU", "what": f"{first['step']}: {first['detail']}", "next": first["fix"] or "See the rows below.",
                "link": link}
    if waiting:
        return {"status": "NEEDS YOU", "what": f"Plan run {waiting['plan_run']} of {waiting['change']} is ready: {waiting['changes']} "
                f"change(s), envelope {waiting['envelope12']}.", "next": "Open cap-admin, check the plan, then approve and apply it there.",
                "link": link}
    what = result.get("banner") if result.get("mode") == "check" else f"mode {result.get('mode')} finished, with nothing to fix."
    return {"status": "DONE", "what": what or "Nothing to fix.", "next": "Nothing else here: the rest is in the cap-admin app.", "link": link}


def show(rows: list, outline: dict | None = None, judged_from: int = 0) -> None:
    """The cell's output: the three lines, then every row that needs the person, in full, then every row (the exit value keeps them all)."""
    def print_row(row: dict) -> None:
        print(f"{row['result']:8} {row['step']}: {row['detail']}")
        if row["fix"]:
            print(f"{'':9}-> {row['fix']}")

    if outline:
        print(f"{outline['status']:10} {outline['what']}")
        print(f"{'NEXT':10} {outline['next']}")
        print(f"{'LINK':10} {outline['link'] or '-'}")
        needs = [r for r in rows[judged_from:] if attention(r)] + [r for r in rows[:judged_from] if r["result"] == "STOP"]
        print(f"\nNeeds you ({len(needs)}):" if needs else "\nNeeds you: nothing.")
        for row in needs:
            print_row(row)
        print(f"\nEvery row ({len(rows)}):")
    for row in rows:
        print_row(row)


def make_widgets(dbutils, client, recovery: bool = False) -> None:
    """Every widget this notebook reads: the main notebook's seven, and the recovery notebook's five more. The widgets cell calls it, so
    the bar shows them on the first Run all, and main calls it again, which changes nothing once they exist."""
    dbutils.widgets.dropdown("mode", "check", RECOVERY_MODES if recovery else MAIN_MODES, "Mode")
    dbutils.widgets.text("release", "", "Release anchor (the SHA-256 on the release page)")
    dbutils.widgets.text("catalog", client.metastores.current().default_catalog_name or "", "Kit catalog")
    dbutils.widgets.text("env", "prod", "Environment name")
    dbutils.widgets.text("warehouse", "", "SQL warehouse ID (first install; read from kit.yaml after)")
    dbutils.widgets.text("trace_table", "", "Trace table, catalog.schema.table or unavailable (skip kit trace reads)")
    dbutils.widgets.text("confirm", "", "The word a stop asks for, to accept what it lists")
    if recovery:
        dbutils.widgets.text("account", "", "Account ID (only if the notebook asks)")
        dbutils.widgets.text("adopt", "", "Adopt these existing SPs or approvers group (application IDs or the group's ID, comma-separated)")
        dbutils.widgets.text("change", "", "Change set id (approve, apply)")
        dbutils.widgets.text("plan_run", "", "The approved plan run (apply)")
        dbutils.widgets.text("verdict", "", "Eval run this approval relied on (optional; approve)")


def check_banner(client, volumes: Path, widgets: dict) -> str:
    """mode check's first line, and the exit value's second key: it only reads, and says what to set to store a release, by what's
    installed (the install record, read as intake reads it). Clean room H: a check was run for a prepare, and the only sign was a key in
    the exit value. It never raises: whatever can't be read leaves the generic words."""
    head = "READ ONLY: mode = check stores nothing and changes nothing."
    try:
        anchor, catalog, env = widgets["release"], widgets["catalog"], widgets["env"]
        if not anchor:
            return head + " To store a release, type its anchor, then set mode = install (or upgrade, on an installed environment)."
        inbox = volumes / catalog / SCHEMA / VOLUME
        ci = (read_record(inbox / "config" / env / "identities.json").get("service_principals") or {}).get("cap-ci") or {}
        record = None
        if ci.get("application_id"):
            record, _ = install_of(client, f"{kit_folder_of(inbox, env, ci['application_id']).rstrip('/')}/{INSTALL_RECORD}", env)
        wanted = anchor[:12]
        if record is None:
            return head + f" To install release {wanted}, set mode = install."
        if record["status"] != "finished":
            return head + (f" An install of release {record['release'][:12]} started and hasn't finished: to resume it with this release, run "
                           f"mode reopen in the recovery notebook ({RECOVERY_NOTEBOOK}).")
        if record["release"] == anchor:
            return head + f" This environment already runs release {wanted}: there's nothing to store."
        return head + f" This environment runs release {record['release'][:12]}. To upgrade it to {wanted}, set mode = upgrade."
    except Exception:  # whatever it was, the intake below shows its own rows and stops by its own rules
        return head + " To store a release, set mode = install (or upgrade, on an installed environment)."


def main(dbutils, client, volumes: Path = Path("/Volumes"), own_source=lambda: None, token_check=None, now=None, clock=time.monotonic,
         sleep=time.sleep, recovery: bool = False) -> dict:
    """One run of the notebook: the main one (recovery False), or ops/recovery.py, which loads this file from the anchor-checked release
    and runs it with recovery True. Each offers and reads only its own widgets and modes."""
    rows: list = []
    result = {"mode": None, "banner": None, "catalog": None, "release": None, "commit": None, "stored": {}, "rows": rows,
              "python": sys.version.split()[0], "zlib": zlib.ZLIB_RUNTIME_VERSION}
    try:
        me = client.current_user.me()
        make_widgets(dbutils, client, recovery)
        mine = MAIN_WIDGETS + (RECOVERY_WIDGETS if recovery else ())
        raw = {k: dbutils.widgets.get(k) if k in mine else "" for k in MAIN_WIDGETS + RECOVERY_WIDGETS + ("developers",)}
        widgets = {k: v.strip() for k, v in raw.items()}
        if widgets["trace_table"] == TRACE_UNAVAILABLE:  # the opt-out must be literal, even where other values allow padding
            widgets["trace_table"] = raw["trace_table"]
        mode = widgets["mode"]
        result.update(mode=mode, catalog=widgets["catalog"], release=widgets["release"] or None, env=widgets["env"])
        if mode != "check":
            del result["banner"]
        offered = RECOVERY_MODES if recovery else MAIN_MODES
        if mode not in offered:  # before anything is read or written
            if not recovery and mode in RECOVERY_MODES:
                raise Stop(f"mode {mode!r} is the recovery notebook's: import {RECOVERY_NOTEBOOK} from the same release, and run it there")
            if recovery and mode in MAIN_MODES:
                raise Stop(f"mode {mode!r} is the main notebook's ({NOTEBOOK}): run it there")
            raise Stop(f"mode {mode!r}: it's one of {', '.join(offered)}")
        if mode == "check":  # the second key of the exit value and the cell's first line: check reads, and stores nothing
            result["banner"] = check_banner(client, volumes, widgets)
            print(result["banner"])
        # install does prepare's steps first, in the same run, and stops wherever prepare would (its confirm word included). Then it
        # reads everything again, as the old install's own check did: a pre-flight line can be a FIX until a grant this run made (cap-ci
        # on the trace table, say), and nothing of install's own (the Job, its run) happens until that second read is all in place.
        def take_in(write: bool) -> None:
            intake(client, me, write, widgets, volumes, own_source, token_check or m2m_check(client.config.host),
                   now or datetime.now(timezone.utc), rows, result, upgrading=mode == "upgrade", notebook=RECOVERY_NOTEBOOK if recovery else NOTEBOOK)

        take_in(mode in ("prepare", "install", "upgrade"))
        if mode == "install":
            result["judged_from"] = len(rows)
            step(rows, "read again", "INFO", "prepare's steps are done: everything they make is read again, and install goes on only if it's "
                 "all in place")
            take_in(False)
        if mode == "upgrade":
            upgrade(client, me, widgets["catalog"], widgets["env"], volumes, rows, result, now or datetime.now(timezone.utc), clock, sleep)
        if mode == "install":
            install_job(client, me, widgets["catalog"], widgets["env"], volumes / widgets["catalog"] / SCHEMA / VOLUME, rows, result,
                        clock, sleep)
        if mode == "reopen":
            reopen(client, me, widgets["env"], volumes / widgets["catalog"] / SCHEMA / VOLUME, widgets["confirm"], rows, result,
                   now or datetime.now(timezone.utc))
        if mode == "remove":
            remove(client, me, widgets["env"], volumes / widgets["catalog"] / SCHEMA / VOLUME, widgets["confirm"], rows, result,
                   now or datetime.now(timezone.utc), clock, sleep)
        if mode == "approve":
            approve(client, me, widgets["catalog"], widgets["env"], volumes, widgets["change"], widgets["confirm"], rows, result,
                    now or datetime.now(timezone.utc), clock, sleep, widgets["verdict"])
        if mode == "apply":
            apply(client, me, widgets["catalog"], widgets["env"], volumes, widgets["change"], widgets["plan_run"], rows, result, clock, sleep)
        if mode == "approvals-table":
            approvals_table(client, me, widgets["catalog"], widgets["env"], volumes, widgets["confirm"], rows, result, clock, sleep)
        if mode == "repin":
            repin(client, me, widgets["catalog"], widgets["env"], volumes, widgets["confirm"], rows, result, sleep)
    except Stop as stopped:
        step(rows, "stopped", "STOP", str(stopped))
    except DatabricksError as error:
        step(rows, "stopped", "STOP", f"a workspace call failed ({type(error).__name__}): {str(error).splitlines()[0][:300]}")
    except OSError as error:  # the volume, read or written through its /Volumes path
        step(rows, "stopped", "STOP", f"{type(error).__name__}: {error}")
    except Exception as error:  # anything else: its class only, since an SDK error's text can carry a response body
        step(rows, "stopped", "STOP", f"an unexpected {type(error).__name__} stopped the notebook")
    finally:
        result["summary"] = summary(rows, result)
        show(rows, result["summary"], result.get("judged_from", 0))  # on every path: the three lines, what needs you, then every row
    result.pop("developer_pages", None)  # the pages themselves stay out of the exit value: install wrote them, or nothing does
    return result


def m2m_check(host: str):
    """A new secret is checked by minting one token with it before it's stored: a bare SP has no workspace entitlements yet, so an API
    call would be refused even with a good secret. A new secret can take a few seconds to work."""
    def check(client_id: str, secret: str) -> None:
        failed = ""
        for _ in range(12):
            try:
                Config(host=host, client_id=client_id, client_secret=secret, auth_type="oauth-m2m").authenticate()
                return
            except Exception as error:  # only its class is kept: nothing about a credential is shown
                failed = type(error).__name__
                time.sleep(5)
        raise Stop(f"no token could be minted with cap-trial's new secret within 60 s ({failed})")

    return check


def _notebook_path(dbutils) -> str | None:
    """This notebook's workspace path: modern serverless REPL context first (dbruntime.databricks_repl_context), then legacy JVM dbutils."""
    try:
        from dbruntime.databricks_repl_context import get_context

        ctx = get_context()
        raw = getattr(ctx, "notebookPath", None)
        path = raw() if callable(raw) else raw
        if isinstance(path, str) and path.startswith("/"):
            return path
    except Exception:
        pass
    try:
        path = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
        if isinstance(path, str) and path.startswith("/"):
            return path
    except Exception:
        pass
    return None


def own_source(dbutils, client) -> str | None:
    """This notebook's source, through the Workspace API: serverless can't read /Workspace files reliably on a new workspace."""
    try:
        path = _notebook_path(dbutils)
        if not path:
            return None
        return base64.b64decode(client.workspace.export(path, format=ExportFormat.SOURCE).content).decode()
    except Exception:  # no path or no export (a job run of a copy, say): the mistake check is skipped, and the notebook says so
        return None


# COMMAND ----------

# Widgets an older release's notebook made and this one doesn't (LEGACY_WIDGETS): a notebook imported over an older one keeps its
# widgets, so they're removed here. In a cell of their own, since a widget can't be made in the cell that removed one; nothing is made
# again, so a value one held is gone with it.
if "dbutils" in globals():
    for legacy in LEGACY_WIDGETS:
        try:
            globals()["dbutils"].widgets.remove(legacy)
        except Exception:  # not there: nothing to remove
            pass

# COMMAND ----------

# The widgets, in a cell of their own, made with the notebook's own dbutils: the bar shows them on the first Run all, and main reads
# these same ones. In clean room 4a, run interactively on serverless, widgets made only inside main's cell never reached the bar.
# Not proved which cause it was, and this covers both: that cell ends with dbutils.notebook.exit, and it took dbutils from
# databricks.sdk.runtime, whose fallback (RemoteDbUtils, on any error building the notebook's namespace) has widgets that never
# reach the bar and read only their defaults. Run as jobs, as the v4 proofs were, it didn't fall back.
if "dbutils" in globals():
    from databricks.sdk import WorkspaceClient

    try:
        make_widgets(globals()["dbutils"], WorkspaceClient())
    except Exception as error:  # only its class, stricter than main (which shows a Databricks error's first line): its text can carry a response body
        print(f"STOP     widgets: {type(error).__name__}; main's cell makes them again, and stops the same way if that fails")

# COMMAND ----------

# The notebook's own dbutils, which only a notebook defines (the tests import this file as a module, without it), not
# databricks.sdk.runtime's (see the widgets cell), so main reads the widgets the bar shows.
if "dbutils" in globals():
    from databricks.sdk import WorkspaceClient

    notebook_dbutils = globals()["dbutils"]
    workspace = WorkspaceClient()
    outcome = main(notebook_dbutils, workspace, own_source=lambda: own_source(notebook_dbutils, workspace))
    notebook_dbutils.notebook.exit(json.dumps(outcome))
