"""cap-deploy's plan mode (PR-2a-1, PR-2a-2) and bootstrap mode (PR-2a-3a to PR-2a-3c) on a real release of this tree, with the workspace,
the CLI and the downloads replaced by fakes: what it refuses, the commands it runs and in what order, and what each command's environment
holds."""

import base64
import hashlib
import inspect
import io
import json
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from conftest import REPO, commit_of_this_tree, release_of

CI = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
CI_ID = "4711"  # cap-ci's workspace user ID, which query history filters on
HOST = "https://example-dev.cloud.databricks.com"
BUNDLE_KEYS = {"PATH", "HOME", "DATABRICKS_HOST", "DATABRICKS_CONFIG_FILE", "TF_IN_AUTOMATION", "CHECKPOINT_DISABLE",
               "DATABRICKS_CLI_DISABLE_TELEMETRY", "DATABRICKS_TOKEN", "DATABRICKS_AUTH_TYPE"}


class Workspace:
    """The Workspace API as the SDK answers it, for the install record: files by path, base64 content, NotFound for a missing file and
    ResourceAlreadyExists for a write over one without overwrite. `writes` holds each write's path, overwrite flag and, once `seen` is
    set, how many commands the runner had run by then."""

    def __init__(self, files=None, fail=None, folders=()):
        self.files, self.fail = dict(files or {}), dict(fail or {})
        self.calls, self.writes, self.seen = [], [], None
        self.folders = set(folders)  # folders that exist (a bundle root a destroy didn't remove)
        self.roots: set[str] = set()  # bundle roots that exist until their bundle's destroy removes them (removal() sets them)

    def get_status(self, path):
        from databricks.sdk.errors import NotFound

        self.calls.append(("get_status", path))
        if path not in self.files and path not in self.folders and path not in self.roots:
            raise NotFound(f"Path ({path}) doesn't exist.")
        return SimpleNamespace(path=path)

    def delete(self, path, recursive=False):
        from databricks.sdk.errors import NotFound

        self.calls.append(("delete", path))
        if path not in self.files:
            raise NotFound(f"Path ({path}) doesn't exist.")
        del self.files[path]

    def mkdirs(self, path):
        self.calls.append(("mkdirs", path))
        if "mkdirs" in self.fail:
            raise self.fail["mkdirs"]

    def export(self, path, format=None):
        from databricks.sdk.errors import NotFound

        self.calls.append(("export", path, format.value))
        if "export" in self.fail:
            raise self.fail["export"]
        if path not in self.files:
            raise NotFound(f"Path ({path}) doesn't exist.")
        return SimpleNamespace(content=base64.b64encode(self.files[path]).decode())

    def import_(self, path, content=None, format=None, overwrite=None):
        from databricks.sdk.errors import ResourceAlreadyExists

        self.calls.append(("import", path, format.value, overwrite))
        if "import" in self.fail:
            raise self.fail["import"]
        if path in self.files and not overwrite:
            raise ResourceAlreadyExists(f"{path} already exists")
        self.files[path] = base64.b64decode(content)
        self.writes.append((path, overwrite, self.seen() if self.seen else None))


class InputFiles:
    """Files API metadata and writes backed by the local volume paths the real reader uses."""

    def __init__(self):
        self.calls = []
        self.checks = []

    def get_metadata(self, file_path: str):
        from databricks.sdk.errors import NotFound

        self.checks.append((file_path, len(self.calls)))
        try:
            info = Path(file_path).stat()
        except FileNotFoundError:
            raise NotFound(file_path) from None
        assert stat.S_ISREG(info.st_mode)
        return SimpleNamespace(content_length=info.st_size)

    def upload(self, file_path, contents, *, overwrite):
        assert overwrite is False and isinstance(file_path, str) and isinstance(contents, io.BytesIO)
        path = Path(file_path)
        assert "/cap_ops/inputs/" in file_path and not file_path.startswith("/Volumes/")
        self.calls.append(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as f:
            f.write(contents.read())


class Client:
    """The Job's workspace client: who it is, where, a new token at every authenticate(), and the Workspace API."""

    def __init__(self, user=CI, host=HOST, workspace=None):
        self.minted = []
        self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name=user, id=CI_ID))
        self.config = SimpleNamespace(host=host, authenticate=self.authenticate)
        self.workspace = workspace if workspace is not None else Workspace()
        self.files = InputFiles()
        self.postgres = Postgres()
        self.api_client = Permissions()

    def authenticate(self):
        self.minted.append(f"tok-{len(self.minted) + 1}-{'x' * 20}")
        return {"Authorization": f"Bearer {self.minted[-1]}"}


# Terraform's output catalog_users in every fake plan (PR-2a-6): a person who already holds USE_CATALOG, and a group through
# ALL_PRIVILEGES, so a run grants nothing unless a test says otherwise.
CATALOG_USERS = ["admin@example.invalid", "developers"]
HELD = {"admin@example.invalid": {"USE_CATALOG"}, "developers": {"ALL_PRIVILEGES"}}


class Permissions:
    """The UC permissions API catalog_access calls through api_client.do: each principal's effective privileges on a catalog, and
    PATCHes, recorded (a remove is applied too, so a test can see one was sent). `refuse` maps a principal, or "PATCH", to an error."""

    def __init__(self, held=None, refuse=None, sticky=()):
        self.held = {p: set(v) for p, v in (HELD if held is None else held).items()}
        self.refuse, self.sticky, self.calls = refuse or {}, set(sticky), []
        self.jobs = None  # the Jobs API the Job-only check reads (deploy_run sets one matching its argv), its own calls apart
        self.history: list[list[dict]] = []  # query history's FAILED statements: each read takes the next page; the last repeats
        self.more, self.do_history = False, None  # has_next_page on every page; or an answer of any shape
        self.table_id = TABLE_ID  # the approvals table's UC ID tables/get answers (None: NotFound), which bootstrap pins (PR-2b-3a)
        # cap_obs's effective permissions, page by page, which apply reads for EXTERNAL_USE_SCHEMA (PR-2b-3a-2), and each read's query
        self.schema_pages = [[{"principal": "admin@example.invalid", "privileges": [
            {"privilege": "ALL_PRIVILEGES", "inherited_from_type": "CATALOG", "inherited_from_name": "c"}]}]]
        self.schema_reads: list[tuple[str, dict]] = []
        # The Statement API record_ci_runs writes cap_obs.ci_runs through (II-7): each body kept in `statements`, apart from `calls`; the
        # reply is a dict, or an exception to raise, or a list of those, one per statement in turn. Never a real table: nothing here
        # reaches a workspace.
        self.statements: list[dict] = []
        self.statement_reply: dict | Exception | list = {"status": {"state": "SUCCEEDED"}}
        # The workspace's groups (SCIM), for command_center_group's check; an exception to raise instead
        self.workspace_groups: list[dict] | Exception = [{"id": "1", "displayName": "admins"}]
        self.group_reads: list[dict] = []
        # GET /api/2.0/apps/<name> replies for admin_code's pre-check & bounded poll: None raises NotFound (legacy tests), or a
        # dict/Exception, or a list popped in turn (repeating the last item once exhausted).
        self.app_reply: dict | Exception | list | None = None
        self.app_reads: list[str] = []

    def do(self, method, path, query=None, body=None):
        if path.startswith("/api/2.2/jobs/") or path.startswith("/api/2.0/permissions/jobs/"):
            return self.jobs.do(method, path, query, body)
        if method == "GET" and path == "/api/2.0/preview/scim/v2/Groups":  # command_center_group's check: workspace groups by name
            self.group_reads.append(query)
            if isinstance(self.workspace_groups, Exception):
                raise self.workspace_groups
            name = re.fullmatch(r'displayName eq "(.*)"', query["filter"])[1]  # SCIM's eq on a string ignores case (RFC 7644 3.4.2.2)
            return {"Resources": [g for g in self.workspace_groups if g["displayName"].lower() == name.lower()]}
        if method == "POST" and path == "/api/2.0/sql/statements":
            self.statements.append(body)
            reply = self.statement_reply.pop(0) if isinstance(self.statement_reply, list) else self.statement_reply
            if isinstance(reply, Exception):
                raise reply
            return reply
        if method == "GET" and path.startswith("/api/2.1/unity-catalog/tables/") and path.endswith(".cap_obs.change_approvals_v1"):
            from databricks.sdk.errors import NotFound

            if self.table_id is None:
                raise NotFound("no such table")
            return {"table_id": self.table_id}
        if method == "GET" and path.startswith("/api/2.1/unity-catalog/effective-permissions/schema/"):
            if "SCHEMA" in self.refuse:
                raise self.refuse["SCHEMA"]
            self.schema_reads.append((path, dict(query or {})))
            page = int((query or {}).get("page_token") or 0)
            more = page + 1 < len(self.schema_pages)
            return {"privilege_assignments": self.schema_pages[page], **({"next_page_token": str(page + 1)} if more else {})}
        if method == "GET" and path.startswith("/api/2.0/apps/"):
            self.app_reads.append(path)
            if self.app_reply is None:
                from databricks.sdk.errors import NotFound

                raise NotFound("no app configured")
            reply = (self.app_reply.pop(0) if len(self.app_reply) > 1 else self.app_reply[0]) if isinstance(self.app_reply, list) else self.app_reply
            if isinstance(reply, Exception):
                raise reply
            return reply
        self.calls.append((method, path, query, body))
        if method == "GET" and path.startswith("/api/2.1/unity-catalog/effective-permissions/catalog/"):
            if query["principal"] in self.refuse:
                raise self.refuse[query["principal"]]
            return {"privilege_assignments": [{"principal": query["principal"], "privileges": [
                {"privilege": x} for x in sorted(self.held.get(query["principal"], ()))]}]}
        if method == "GET" and path == "/api/2.0/sql/history/queries":
            if "HISTORY" in self.refuse:
                raise self.refuse["HISTORY"]
            if self.do_history:
                return self.do_history()
            page = (self.history.pop(0) if len(self.history) > 1 else self.history[0]) if self.history else []
            return {"res": page, **({"has_next_page": True} if self.more else {})}
        if method == "PATCH" and path.startswith("/api/2.1/unity-catalog/permissions/catalog/"):
            if "PATCH" in self.refuse:
                raise self.refuse["PATCH"]
            for change in body["changes"]:
                if change["principal"] not in self.sticky:  # sticky: the grant doesn't show on reading back
                    self.held.setdefault(change["principal"], set()).update(change.get("add", []))
                self.held.get(change["principal"], set()).difference_update(change.get("remove", []))
            return {}
        raise AssertionError(f"an API call catalog_access doesn't make: {method} {path}")

    def patches(self):
        return [c[3] for c in self.calls if c[0] == "PATCH"]


JOB, RUN = 77, 4242
TABLE_ID = "0a0b0c0d-1111-4222-8333-444455556666"


class Jobs:
    """The Jobs API cap-deploy's Job-only check reads (PR-2a-7): the one cap-deploy-<env> Job tagged cap_kit: bootstrap, whose spec
    names the run's release, zip, environment and inputs, and this run, RUNNING, with its parameters. Tests bend any part of it."""

    def __init__(self, a):
        params = ["--release-zip", a.release_zip, "--release", a.release, "--env", a.env, "--mode", "{{job.parameters.mode}}",
                  "--dry-run={{job.parameters.dry_run}}", "--discard-history={{job.parameters.discard_history}}",
                  "--job-run", "{{job.run_id}}"] + (["--config", a.config] if a.config else []) + (
                  ["--change-id={{job.parameters.change}}", "--plan-run={{job.parameters.plan_run}}", "--approvers-group",
                   a.approvers_group] if a.approvers_group else [])
        self.list = [{"job_id": JOB, "settings": {"name": f"cap-deploy-{a.env}", "tags": {"cap_kit": "bootstrap", "cap_env": a.env}}}]
        self.job = {"job_id": JOB, "settings": {"name": f"cap-deploy-{a.env}", "max_concurrent_runs": 1,
                                                "tasks": [{"python_wheel_task": {"parameters": params}}]}}
        self.runs = {RUN: {"run_id": RUN, "job_id": JOB, "status": {"state": "RUNNING"}, "job_parameters": [
            {"name": "mode", "default": "bootstrap", "value": a.mode},
            {"name": "dry_run", "default": "false", **({"value": "true"} if a.dry_run else {})},
            {"name": "discard_history", "default": "false", **({"value": "true"} if a.discard_history else {})}] + ([
            {"name": "change", "default": "", **({"value": a.change_id} if a.change_id else {})},
            {"name": "plan_run", "default": "", **({"value": a.plan_run} if a.plan_run else {})}] if a.approvers_group else [])}}
        self.outputs: dict[int, dict] = {}  # runs/get-output by task run ID (PR-2b-3a's plan runs)
        self.active = [[{"run_id": RUN, "status": {"state": "RUNNING"}}]]  # each runs/list call takes the next; the last repeats
        self.refuse, self.calls = None, []
        # the Job's ACL (M7): its owner, the person who made it, and admins' CAN_MANAGE, which every Job inherits. An exception: raised
        self.acl = [{"user_name": "admin@example.invalid", "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]},
                    {"group_name": "admins", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": True,
                                                                  "inherited_from_object": ["/jobs/"]}]}]

    def do(self, method, path, query=None, body=None):
        self.calls.append((method, path, query))
        if self.refuse:
            raise self.refuse
        if path == f"/api/2.0/permissions/jobs/{self.job['job_id']}":
            if isinstance(self.acl, Exception):
                raise self.acl
            return {"job_id": f"/jobs/{self.job['job_id']}", "access_control_list": self.acl}
        if path == "/api/2.2/jobs/list":
            return {"jobs": [j for j in self.list if j["settings"]["name"] == query["name"]]}
        if path == "/api/2.2/jobs/get":
            return self.job if query["job_id"] == self.job["job_id"] else {}
        if path == "/api/2.2/jobs/runs/get":
            return self.runs.get(query["run_id"], {})
        if path == "/api/2.2/jobs/runs/list":
            return {"runs": self.active.pop(0) if len(self.active) > 1 else self.active[0]}
        if path == "/api/2.2/jobs/runs/get-output":
            return self.outputs.get(query["run_id"], {})
        raise AssertionError(f"a Jobs call cap-deploy doesn't make: {method} {path}")


class Postgres:
    """The Lakebase projects API: delete_project (purged or not) and get_project."""

    def __init__(self, projects=("projects/cap-tfstate",), keep=False):
        self.projects, self.keep, self.deletes = set(projects), keep, []

    def delete_project(self, name, purge=None):
        from databricks.sdk.errors import NotFound

        self.deletes.append((name, purge))
        if name not in self.projects:
            raise NotFound(f"project {name} not found")
        if not self.keep:
            self.projects.discard(name)
        return SimpleNamespace(wait=lambda: None)  # SDK 0.168.0's DeleteProjectOperation: wait(), no result()

    def get_project(self, name):
        from databricks.sdk.errors import NotFound

        if name not in self.projects:
            raise NotFound(f"project {name} not found")
        return SimpleNamespace(name=name)


STATE_HOST = "ep-test.database.example.invalid"
SHOW = {"resource_changes": [
    {"address": "databricks_grant.a", "change": {"actions": ["no-op"]}},
    {"address": "data.databricks_group.admins", "change": {"actions": ["read"]}},
], "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": CATALOG_USERS}}}}


def bundle_plan_json(actions: dict, first=False) -> str:
    """A `bundle plan -o json` reply (bundle/deployplan/plan.go @v1.26.0): a first plan has no lineage or serial (omitempty)."""
    head = {} if first else {"lineage": "lin-1", "serial": 3}
    return json.dumps({"plan_version": 2, "cli_version": "1.26.0", **head,
                       "plan": {k: ({"action": a} if isinstance(a, str) else a) for k, a in actions.items()}}, indent=2)


UNCHANGED = {"resources.schemas.cap_gateway": "skip", "resources.volumes.clients": "skip"}
# `apps get cap-admin` of an app running a deployment of the admin bundle's synced source (dev's shape, read 2026-11-23), for
# admin_values()'s kit_folder and environment.
APP = {"name": "cap-admin", "compute_status": {"state": "ACTIVE"}, "app_status": {"state": "RUNNING"},
       "active_deployment": {"status": {"state": "SUCCEEDED"}, "source_code_path": "/Workspace/Users/ci/.bundle/cap-admin/dev/files/app"}}


class Runner:
    """Answers terraform console with fixed bundle values, the CLI with a 0-change plan (or, per bundle, the plans in `plans`, one per
    plan call in turn), Lakebase with its endpoint and a new credential each time, and Terraform's init, plan and show; records every
    call, and the saved plan each `bundle deploy --plan` was given."""

    def __init__(self, values, fail=None, stderr="", tf_plan_rc=0, show=None, endpoint=None, plans=None, app="default", tf_plans=None,
                 shows=None, applies=None, configs=None, state=(), import_rc=0):
        self.values, self.fail, self.stderr, self.calls = values, fail, stderr, []
        self.tf_plan_rc, self.show, self.credentials = tf_plan_rc, show or SHOW, []
        self.endpoint = endpoint if endpoint is not None else {"status": {"hosts": {"host": STATE_HOST}}}
        self.plans = {b: list(p) for b, p in (plans or {}).items()}
        self.deployed: list[tuple[str, str]] = []
        self.app = app if app != "default" else APP
        # Terraform in turn: each plan's -detailed-exitcode, each show's JSON, each apply's exit code (else tf_plan_rc, show, 0)
        self.tf_plans, self.shows, self.applies = list(tf_plans or []), list(shows or []), list(applies or [])
        self.sequenced = bool(tf_plans or shows or applies)  # without them, plan mode's tests see the plan text they always have
        # The coding-agent configs the API lists (none published by default), the addresses `terraform state list` prints, and the
        # import's exit code
        self.configs, self.state, self.import_rc = list(configs or []), (None if state is None else list(state)), import_rc
        # remove mode: what each bundle's destroy lists, what's destroyed and unbound, and the addresses a destroy leaves in state
        self.destroy_lists: dict[str, list] = {}
        self.destroyed: list[str] = []
        self.unbound: list[tuple[str, str]] = []
        self.destroying, self.survives = False, set()
        self.workspace = None  # removal(): the Workspace whose roots a destroy removes

    def __call__(self, cmd, env, cwd, stdin=""):
        self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
        if cmd[0] == "terraform" and "console" in cmd:
            return 0, json.dumps(json.dumps(self.values)) + "\n", ""
        if cmd[:3] == ["databricks", "postgres", "get-endpoint"]:
            return 0, json.dumps(self.endpoint), ""
        if cmd[:3] == ["databricks", "postgres", "generate-database-credential"]:
            self.credentials.append(f"pg-{len(self.credentials) + 1}-{'y' * 20}")
            return 0, json.dumps({"token": self.credentials[-1]}), ""
        if cmd[:3] == ["databricks", "api", "get"] and cmd[3] == "/api/ai-gateway/v2/coding-agent-configs":
            return 0, json.dumps({"coding_agent_configs": self.configs}), ""
        if cmd[0] == "terraform" and cmd[1:3] == ["state", "list"]:
            if self.state is None:  # no state yet: what Terraform 1.17.1 says on a new pg backend schema
                return 1, "", ("No state file was found!\n\nState management commands require a state file. Run this command\n"
                               "in a directory where Terraform has been run or use the -state flag\nto point the command to a specific "
                               "state location.\n")  # errStateNotFound, internal/command/state_list.go @v1.17.1
            return 0, "".join(f"{a}\n" for a in self.state), ""
        if cmd[0] == "terraform" and cmd[1:3] == ["state", "rm"]:
            self.state = [a for a in self.state if a != cmd[-1]]
            return 0, f"Removed {cmd[-1]}\nSuccessfully removed 1 resource instance(s).\n", ""
        if cmd[0] == "terraform" and cmd[1] == "import":
            return (0, "Import successful!\n", "") if self.import_rc == 0 else \
                (self.import_rc, "", f"Error: import failed\nPGPASSWORD={env.get('PGPASSWORD')}\n")
        if cmd[0] == "terraform":
            if cmd[1] == "plan":
                self.destroying = "-destroy" in cmd
                if not self.sequenced:
                    return self.tf_plan_rc, "Plan: 0 to add, 0 to change, 0 to destroy.\n" if self.tf_plan_rc != 1 else "", \
                        f"Error: boom {env.get('PGPASSWORD')}\n" if self.tf_plan_rc == 1 else ""
                rc = self.tf_plans.pop(0)
                text = {0: "No changes. Your infrastructure matches the configuration.\n", 2: "Plan: 3 to add, 0 to change, 0 to destroy.\n"}
                return rc, text.get(rc, ""), f"Error: boom {env.get('PGPASSWORD')}\n" if rc == 1 else ""
            if cmd[1] == "show":
                return 0, json.dumps(self.shows.pop(0) if self.shows else self.show), ""
            if cmd[1] == "apply" and self.destroying:
                rc = self.applies.pop(0) if self.applies else 0
                if rc == 0:
                    self.state = [a for a in self.state if a in self.survives]
                return (rc, "Apply complete! Resources: 0 added, 0 changed, 9 destroyed.\n", "") if rc == 0 else (rc, "", "Error: delete failed\n")
            if cmd[1] == "apply":
                rc = self.applies.pop(0) if self.applies else 0
                return (rc, "Apply complete! Resources: 3 added, 0 changed, 0 destroyed.\n", "") if rc == 0 else \
                    (rc, "", f"Error: cannot create sql table: statement failed to execute: FAILED\nPGPASSWORD={env.get('PGPASSWORD')}\n")
            return 0, "Terraform has been successfully initialized!\n", ""
        bundle = Path(cwd).name
        if self.fail and self.fail == (bundle, cmd[2]):
            token = env.get("DATABRICKS_TOKEN", "")
            return 1, "", f"Error: something broke\nAuthorization: Bearer {token}\n{self.stderr}"
        if cmd[2] == "plan":
            queue = self.plans.get(bundle)
            reply = queue.pop(0) if queue else bundle_plan_json(UNCHANGED)
            if reply is None:  # this plan call fails
                return 1, "", f"Error: plan failed\nAuthorization: Bearer {env.get('DATABRICKS_TOKEN', '')}\n"
            return 0, reply + "\n", ""
        if cmd[:3] == ["databricks", "apps", "get"]:
            return (0, json.dumps(self.app), "") if self.app is not None else (1, "", "Error: App with name cap-admin does not exist\n")
        if cmd[2:4] == ["deployment", "unbind"]:
            self.unbound.append((bundle, cmd[4]))
            return 0, "", f"Unbound {cmd[4]}\n"
        if cmd[2] == "destroy":
            self.destroyed.append(bundle)
            if self.workspace is not None:  # the CLI deletes the root's files and its empty folders (destroy.go removeEmptyDirs)
                self.workspace.roots.discard(f"{KIT_FOLDER}/.bundle/cap-{bundle}/prod")
            listed = "".join(f"  delete resources.{k}\n" for k in self.destroy_lists.get(bundle, [f"jobs.{bundle}_thing"]))
            return 0, "", f"The following resources will be deleted:\n{listed}\nAll files and directories at the following location will be " \
                          f"deleted: /x\n\nDestroy: {len(self.destroy_lists.get(bundle, [1]))} deleted\n"
        if cmd[2] == "deploy":
            saved = Path(cmd[cmd.index("--plan") + 1])
            self.deployed.append((bundle, saved.read_text()))
            return 0, "", "Deploying resources...\nDeployment complete!\n"
        return 0, "Validation OK!\n", ""


def values(commit, **over):
    v = {"problems": [], "target": "dev", "host": HOST, "vars": {
        "core": {"catalog": "c", "ci_application_id": CI, "environment": "dev"},
        "admin": {"catalog": "c", "admin_user": "a@example.invalid"},
        "telemetry": {"catalog": "c", "warehouse_id": "wh"},
        "evals": {"catalog": "c", "kit_commit": commit}}}
    v.update(over)
    return v


KIT_FOLDER = "/Workspace/Users/ci"
RECORD_AT = f"{KIT_FOLDER}/.cap-deploy/install.json"


def boot_values(commit):
    """values() with core's kit_folder, where bootstrap mode keeps its install record (plan mode's fixture, the old path, has none)."""
    v = values(commit)
    v["vars"]["core"]["kit_folder"] = KIT_FOLDER
    return v


def deploy_run(kit, tools, *args, runner=None, client=None, built_for=None, work_root=None, release=None):
    pins, downloader = tools
    runner = runner or Runner(values(kit["commit"]))
    client = client or Client()
    argv = ["--release-zip", str(kit["zip"]), "--release", release or kit["anchor"], "--env", "dev", *args]
    a = kit["deploy"].parse(argv)
    if a.mode in ("bootstrap", "remove", "drift-check") and "--job-run" not in args and not getattr(client, "no_job_run", False):
        argv += ["--job-run", str(RUN)]  # a run of the Job, as the notebook's install starts it (PR-2a-7)
    if getattr(client.api_client, "jobs", "absent") is None:
        client.api_client.jobs = Jobs(a)
    rc = kit["deploy"].main(argv, client=client, runner=runner, downloader=downloader, tools=pins, work_root=work_root,
                            built_for=built_for or kit["commit"])
    return rc, runner, client


def test_plan_mode_validates_then_plans_each_bundle_in_deploy_order(kit, tools, tmp_path):
    rc, runner, client = deploy_run(kit, tools, "--stages", "evals,core,telemetry,admin", work_root=tmp_path)

    assert rc == 0
    console, *bundle_calls = runner.calls
    assert not any(c["cmd"][0] == "terraform" and "console" not in c["cmd"] for c in runner.calls)  # no terraform stage asked for
    assert console["cmd"][:3] == ["terraform", console["cmd"][1], "console"] and f"-var=kit_commit={kit['commit']}" in console["cmd"]
    assert "DATABRICKS_TOKEN" not in console["env"]
    assert [(c["cwd"].name, c["cmd"][2]) for c in bundle_calls] == [
        (b, verb) for b in ("core", "admin", "telemetry", "evals") for verb in ("validate", "plan")]
    for call in bundle_calls:
        bundle = call["cwd"].name
        assert call["cmd"][-2:] == ["-t", "dev"]
        assert not any(t in " ".join(call["cmd"]) for t in client.minted)  # no credential in argv
        assert set(call["env"]) == BUNDLE_KEYS | {f"BUNDLE_VAR_{k}" for k in values(kit["commit"])["vars"][bundle]}
        assert call["env"]["DATABRICKS_AUTH_TYPE"] == "pat" and call["env"]["DATABRICKS_CONFIG_FILE"] == "/dev/null"
        assert call["env"]["DATABRICKS_CLI_DISABLE_TELEMETRY"] == "1" and call["env"]["CHECKPOINT_DISABLE"] == "1"
        assert str(Path(sys.executable).parent) in call["env"]["PATH"].split(":")  # the evals plan builds its wheel with python3
    assert len(client.minted) == len(bundle_calls)  # the credential is asked for a token before each command
    assert [c["env"]["DATABRICKS_TOKEN"] for c in bundle_calls] == client.minted
    assert not list(tmp_path.iterdir())  # the work folder is removed


def test_the_job_environment_never_reaches_a_command(kit, tools, tmp_path, monkeypatch):
    monkeypatch.setenv("BUNDLE_VAR_kit_commit", "")
    monkeypatch.setenv("DATABRICKS_CLIENT_ID", "someone-else")
    _, runner, _ = deploy_run(kit, tools, work_root=tmp_path)

    assert all("DATABRICKS_CLIENT_ID" not in c["env"] and "TF_VAR_ci_client_secret" not in c["env"] for c in runner.calls)
    evals_env = [c["env"] for c in runner.calls if c["cwd"].name == "evals"][0]
    assert evals_env["BUNDLE_VAR_kit_commit"] == kit["commit"]


def test_a_failed_command_stops_the_run_and_its_token_is_not_printed(kit, tools, tmp_path, capsys):
    runner = Runner(values(kit["commit"]), fail=("admin", "plan"))
    rc, runner, client = deploy_run(kit, tools, runner=runner, work_root=tmp_path)

    assert rc == 1
    assert [(c["cwd"].name, c["cmd"][2]) for c in runner.calls[1:]][-1] == ("admin", "plan")  # telemetry and evals never ran
    out = capsys.readouterr().out
    assert "something broke" in out and not any(t in out for t in client.minted)


class Reading(Runner):
    """A Runner that also reads config/<env>/ as the module's console call sees it: each file's name and SHA-256."""

    def __init__(self, *args, env="dev", **kwargs):
        super().__init__(*args, **kwargs)
        self.environment, self.seen = env, None

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[0] == "terraform" and "console" in cmd:
            folder = Path(cwd) / "config" / self.environment
            self.seen = {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(folder.iterdir())}
        return super().__call__(cmd, env, cwd, stdin)


def test_the_old_path_is_unchanged(kit, tools, tmp_path):
    """Without --config, a dev run gives the same commands, working folders, environment keys and stdin as the merged PR-2a-2 code
    (fixtures/old-path.json, written from it before --config replaced --kit-yaml), and plans with the release's own config/dev."""
    golden = json.loads((Path(__file__).parent / "fixtures/old-path.json").read_text())
    runner = Reading(values(kit["commit"]))
    rc, runner, _ = deploy_run(kit, tools, runner=runner, work_root=tmp_path)
    assert rc == 0
    work = str(runner.calls[0]["cwd"].parent)

    def norm(text: str) -> str:
        return text.replace(work, "<work>").replace(kit["commit"], "<commit>")

    calls = [{"cmd": [norm(c) for c in call["cmd"]], "cwd": norm(str(call["cwd"])), "env": sorted(call["env"]), "stdin": call["stdin"]}
             for call in runner.calls]
    assert calls == golden["calls"]
    release = kit["release"] / "config/dev"
    assert runner.seen == {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(release.iterdir())}
    assert sorted(runner.seen) == golden["config_dev"]


def inputs(folder: Path, **change) -> Path:
    """An environment's inputs, as the bootstrap writes them: the four files, plus its identities record."""
    folder.mkdir(parents=True)
    for name in ("kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json", "identities.json"):
        (folder / name).write_text(f"{name} of prod\n")
    for name, how in change.items():
        name = name.replace("_", "-").replace("-json", ".json").replace("-yaml", ".yaml")
        if how is None:
            (folder / name).unlink()
        elif how == "folder":
            (folder / name).mkdir()
        elif how == "link":
            (folder / name).unlink()
            (folder / name).symlink_to(folder / "identities.json")
        else:
            (folder / name).write_text(how)
    return folder


def test_config_puts_the_environments_four_inputs_in_place(kit, tools, tmp_path):
    source = inputs(tmp_path / "config" / "prod")
    runner = Reading(values(kit["commit"], target="kit"), env="prod")
    (tmp_path / "w").mkdir()
    rc, runner, _ = deploy_run(kit, tools, "--env", "prod", "--config", str(source), runner=runner, work_root=tmp_path / "w")
    assert rc == 0
    assert runner.seen == {name: hashlib.sha256(f"{name} of prod\n".encode()).hexdigest()
                           for name in ("client.json", "coding-agent-config.json", "kill-switch.json", "kit.yaml")}
    assert "-var=environment=prod" in runner.calls[0]["cmd"]


@pytest.mark.parametrize("env, change, message", [
    ("prod", {"kill_switch_json": None}, "lacks kill-switch.json"),
    ("prod", {"client_json": None, "kit_yaml": None}, "lacks kit.yaml, client.json"),
    ("prod", {"notes.txt": "x"}, "also holds notes.txt, which nothing reads"),
    ("prod", {"old": "folder"}, "also holds old, which nothing reads"),
    ("prod", {"client_json": "link"}, "client.json isn't a regular file"),
    ("dev", {}, "the release carries config/dev/ already"),
])
def test_config_refuses(kit, tools, tmp_path, env, change, message):
    source = inputs(tmp_path / "config" / env, **change)
    (tmp_path / "w").mkdir()
    with pytest.raises(SystemExit, match=re.escape(message)):
        deploy_run(kit, tools, "--env", env, "--config", str(source), work_root=tmp_path / "w")


def test_a_config_folder_that_cant_be_read_is_a_named_refusal(kit, tools, tmp_path, monkeypatch):
    source = inputs(tmp_path / "config" / "prod")
    (tmp_path / "w").mkdir()

    def unreadable(src, dst):
        raise PermissionError(13, "Permission denied", str(src))

    monkeypatch.setattr(kit["deploy"].shutil, "copyfile", unreadable)
    with pytest.raises(SystemExit, match=re.escape("kit.yaml can't be read (PermissionError: Permission denied)")):
        deploy_run(kit, tools, "--env", "prod", "--config", str(source), work_root=tmp_path / "w")


def test_an_environment_the_release_doesnt_carry_needs_config(kit, tools, tmp_path):
    with pytest.raises(SystemExit, match=re.escape("the release carries no config/prod/: pass --config")):
        deploy_run(kit, tools, "--env", "prod", work_root=tmp_path)
    with pytest.raises(SystemExit, match="isn't a folder"):
        deploy_run(kit, tools, "--env", "prod", "--config", str(tmp_path / "nowhere"), work_root=tmp_path)


@pytest.mark.parametrize("case, message", [
    ("unknown mode", "it's one of plan, bootstrap, remove, apply, approvals-table"),
    ("bootstrap of admin alone", "--mode bootstrap runs the stages from core up to any one, with none skipped"),
    ("bootstrap of core and terraform", "--mode bootstrap runs the stages from core up to any one, with none skipped"),
    ("bootstrap without terraform", "--mode bootstrap runs the stages from core up to any one, with none skipped"),
    ("bad environment", "isn't an environment name"),
    ("underscore environment", "isn't an environment name"),
    ("unknown stage", "each must be one of"),
    ("wrong anchor", "isn't the release's published"),
    ("another release's wheel", "this cap-deploy wheel was built for"),
    ("not cap-ci", "runs as the environment's cap-ci"),
    ("another workspace", "this run's workspace is"),
    ("kit.yaml problems", "config/dev/kit.yaml: bundles/evals needs alert_email"),
    ("tool checksum", "doesn't match the pinned SHA-256"),
])
def test_plan_mode_refuses(kit, tools, tmp_path, case, message):
    pins, downloader = tools
    kwargs = {"work_root": tmp_path}
    args = []
    if case == "unknown mode":
        args = ["--mode", "deploy"]
    elif case == "bootstrap without terraform":
        args = ["--mode", "bootstrap", "--stages", "core,admin,telemetry,evals"]
    elif case == "bootstrap of admin alone":
        args = ["--mode", "bootstrap", "--stages", "admin"]
    elif case == "bootstrap of core and terraform":
        args = ["--mode", "bootstrap", "--stages", "core,terraform"]
    elif case == "bad environment":
        args = ["--env", "../prod"]
    elif case == "underscore environment":
        args = ["--env", "my_env"]  # infra/terraform/workspace refuses it, so cap-deploy does first
    elif case == "unknown stage":
        args = ["--stages", "core,apply"]
    elif case == "wrong anchor":
        kwargs["release"] = "0" * 64
    elif case == "another release's wheel":
        kwargs["built_for"] = "f" * 40
    elif case == "not cap-ci":
        kwargs["client"] = Client(user="someone-else")
    elif case == "another workspace":
        kwargs["client"] = Client(host="https://other.cloud.databricks.com/")
    elif case == "kit.yaml problems":
        kwargs["runner"] = Runner(values(kit["commit"], problems=["bundles/evals needs alert_email: set bundles.evals.alert_email"]))
    elif case == "tool checksum":
        pins = {**pins, "terraform": {**pins["terraform"], "sha256": "0" * 64}}

    with pytest.raises(SystemExit, match=re.escape(message)):
        deploy_run(kit, (pins, downloader), *args, **kwargs)


def test_a_release_inside_a_checkout_is_refused(kit, tools, tmp_path):
    (tmp_path / ".git").mkdir()  # DABs would read this repository's commit for every bundle in the release
    (tmp_path / "inside").mkdir()

    with pytest.raises(SystemExit, match="has a .git"):
        deploy_run(kit, tools, work_root=tmp_path / "inside")


def test_a_release_with_another_verifier_is_refused(kit, tools, tmp_path):
    """The release's evals/harbor/build_wheel.py must be the copy this wheel checks with: one verifier for both."""
    def changed(tree):
        path = tree / "evals/harbor/build_wheel.py"
        path.write_text(path.read_text() + "# a different verifier\n")

    other = release_of(commit_of_this_tree(tmp_path / "repo", edit=changed), tmp_path)
    (tmp_path / "w").mkdir()
    pins, downloader = tools
    with pytest.raises(SystemExit, match="this wheel's verifier isn't the release's"):
        kit["deploy"].main(["--release-zip", str(other["zip"]), "--release", other["anchor"], "--env", "dev"], client=Client(),
                           runner=Runner(values(other["commit"])), downloader=downloader, tools=pins, work_root=tmp_path / "w",
                           built_for=other["commit"])


def test_a_copy_without_a_built_commit_is_refused(kit, tools, monkeypatch):
    monkeypatch.setattr(kit["deploy"], "package_commit", lambda: None)
    pins, downloader = tools

    with pytest.raises(SystemExit, match="has no COMMIT"):
        kit["deploy"].main(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev"], client=Client(),
                           runner=Runner({}), downloader=downloader, tools=pins)


def test_the_verifier_is_the_packages_own(kit):
    """Imported from the unpacked wheel, not from evals/harbor, and byte for byte the repository's build_wheel.py."""
    deploy = kit["deploy"]
    vendored = Path(deploy.build_wheel.__file__)
    assert vendored.parent == Path(deploy.__file__).parent == kit["site"] / "cap_kit_ops" and vendored.name == "build_wheel.py"
    assert vendored.read_bytes() == (REPO / "evals/harbor/build_wheel.py").read_bytes()


def test_a_bundle_plan_is_read_for_its_counts_and_changes_by_key(kit):
    counts, changes = kit["deploy"].bundle_plan(bundle_plan_json({
        "resources.jobs.a": "update", "resources.dashboards.b": "delete", "resources.experiments.c": "recreate", "resources.apps.d": "resize",
        "resources.schemas.e": "skip", "resources.volumes.f": {"action": "delete", "state_only": True},
        "resources.model_services.g": {"action": "delete", "gone": True}, "resources.sql_warehouses.h": "update_id"}), "test plan")

    assert counts == {"update": 1, "delete": 3, "recreate": 1, "resize": 1, "skip": 1, "update_id": 1}
    assert changes == ["resize resources.apps.d", "delete resources.dashboards.b", "recreate resources.experiments.c",
                       "update resources.jobs.a", "delete resources.model_services.g (state only)", "update_id resources.sql_warehouses.h",
                       "delete resources.volumes.f (state only)"]  # by key, every action but skip; the text plan hides state-only deletes
    assert kit["deploy"].bundle_plan(bundle_plan_json({}, first=True), "a first plan") == ({}, [])  # no lineage, no serial, plan: {}


@pytest.mark.parametrize("reply, message", [
    ("Plan: 0 to add", "gave no JSON"),
    ('["plan"]', "isn't an object"),
    ('{"plan_version": 2}', "has no plan"),
    (bundle_plan_json({"resources.jobs.a": ""}), "has action ''"),
    (bundle_plan_json({"resources.jobs.a": {"changes": {}}}), "has action None"),
    (bundle_plan_json({"resources.jobs.a": "migrate"}), "has action 'migrate'"),
])
def test_a_bundle_plan_that_cant_be_read_or_names_an_unknown_action_stops_the_run(kit, reply, message):
    with pytest.raises(SystemExit, match=re.escape(message)):
        kit["deploy"].bundle_plan(reply, "test plan")


def test_the_pinned_tools_are_the_kits_versions(kit):
    pins = json.loads((REPO / "ops/cap_kit_ops/tools.json").read_text())
    client = json.loads((REPO / "config/dev/client.json").read_text())
    terraform = {line.split(":", 1)[1].strip() for wf in (REPO / ".github/workflows").glob("*.yml")
                 for line in wf.read_text().splitlines() if line.strip().startswith("terraform_version:")}

    assert pins["databricks"]["version"] == client["databricks_cli"]
    assert terraform == {pins["terraform"]["version"]}
    for name, pin in pins.items():
        assert pin["version"] in pin["url"] and pin["url"].endswith("_linux_amd64.zip") and re.fullmatch(r"[0-9a-f]{64}", pin["sha256"])


def real_terraform() -> bool:
    """A Terraform 1.17 that can run console, not a stand-in: the kit-admin task image has a stub that answers the version check
    like the real one."""
    if not shutil.which("terraform"):
        return False
    with tempfile.TemporaryDirectory() as empty:
        console = subprocess.run(["terraform", f"-chdir={empty}", "console"], input="1 + 1", capture_output=True, text=True)
    version = subprocess.run(["terraform", "version"], capture_output=True, text=True).stdout
    return console.returncode == 0 and console.stdout.strip() == "2" and version.startswith("Terraform v1.17.")


@pytest.mark.skipif(not real_terraform(), reason="needs Terraform 1.17 on PATH (ops-tests.yml installs the pinned one)")
def test_the_bundle_values_come_from_the_release(kit):
    """The real module, read with the real terraform console the way cap-deploy reads it, on the unpacked release."""
    env = {"PATH": f"{Path(shutil.which('terraform')).parent}:/usr/bin:/bin", "HOME": str(kit["release"].parent),
           "TF_IN_AUTOMATION": "1", "CHECKPOINT_DISABLE": "1"}
    got = kit["deploy"].module_values(kit["release"], "dev", kit["commit"], env, kit["deploy"].run)

    assert got["problems"] == [] and got["target"] == "dev" and got["host"] == HOST
    assert got["vars"]["evals"]["kit_commit"] == kit["commit"] and got["vars"]["core"]["ci_application_id"] == CI


def test_the_wheels_entry_point_fails_the_task_only_for_a_failed_run(kit, monkeypatch):
    """The wheel task's runner counts any SystemExit as a failure, 0 included: success returns."""
    import cap_kit_ops

    monkeypatch.setattr(kit["deploy"], "main", lambda: 0)
    assert cap_kit_ops.run() is None
    monkeypatch.setattr(kit["deploy"], "main", lambda: 1)
    with pytest.raises(SystemExit) as stop:
        cap_kit_ops.run()
    assert stop.value.code == 1


def test_the_terraform_stage_plans_against_the_environments_own_state(kit, tools, tmp_path, capsys):
    rc, runner, client = deploy_run(kit, tools, work_root=tmp_path)

    assert rc == 0
    stages = [c["cwd"].name if c["cmd"][0] == "databricks" and c["cmd"][1] == "bundle" else " ".join(c["cmd"][:3]) for c in runner.calls]
    first_tf = stages.index("databricks postgres get-endpoint")
    assert stages[first_tf - 1] == "admin" and stages[-1] == "evals" and "telemetry" in stages[first_tf:]  # admin → terraform → telemetry
    tf = [c for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]]
    assert [c["cmd"][1] for c in tf] == ["init", "plan", "show"]
    assert "-backend-config=schema_name=cap_workspace_dev" in tf[0]["cmd"] and "-lockfile=readonly" in tf[0]["cmd"]
    assert "-detailed-exitcode" in tf[1]["cmd"] and all(c["cwd"] == tf[0]["cwd"] and c["cwd"].name == "workspace" for c in tf)
    for call, credential in zip(tf, runner.credentials):  # a Lakebase credential asked for before each command
        env = call["env"]
        assert env["PGPASSWORD"] == credential and env["TF_VAR_environment"] == "dev"
        assert env["TF_VAR_ci_token"] == env["DATABRICKS_TOKEN"] and "TF_VAR_ci_client_secret" not in env
        assert env["PG_CONN_STR"] == f"postgres://{CI}@{STATE_HOST}:5432/databricks_postgres?sslmode=verify-full"
        assert not any(secret in " ".join(call["cmd"]) for secret in (credential, env["DATABRICKS_TOKEN"]))
    assert len(set(runner.credentials)) == 3
    out = capsys.readouterr().out
    assert not any(secret in out for secret in runner.credentials + client.minted)
    assert '"step": "terraform_summary", "t"' in out and '"plan": {"read": 1}' in out
    assert '"summary": ["Plan: 0 to add, 0 to change, 0 to destroy."]' in out  # the plan's text beyond its summary isn't printed


def test_a_terraform_plan_with_changes_is_reported_and_an_error_stops_the_run(kit, tools, tmp_path, capsys):
    rc, _, _ = deploy_run(kit, tools, "--stages", "terraform", runner=Runner(values(kit["commit"]), tf_plan_rc=2), work_root=tmp_path)
    assert rc == 0 and '"changes": true' in capsys.readouterr().out

    runner = Runner(values(kit["commit"]), tf_plan_rc=1)
    rc, runner, _ = deploy_run(kit, tools, runner=runner, work_root=tmp_path)
    out = capsys.readouterr().out
    assert rc == 1 and '"failed": "terraform"' in out and not any(c in out for c in runner.credentials)  # the error held one
    assert not any(c["cwd"].name in ("telemetry", "evals") for c in runner.calls)


def test_every_action_terraform_names_is_counted_and_an_unknown_one_stops_the_run(kit):
    show = {"resource_changes": [{"address": f"r.{i}", "change": {"actions": list(a)}} for i, a in enumerate([
        ("no-op",), ("read",), ("create",), ("update",), ("delete",), ("delete", "create"), ("create", "delete"), ("forget",),
        ("forget", "create"), ("create", "forget")])]}
    counts, destructive = kit["deploy"].terraform_summary(show)

    assert counts == {"read": 1, "create": 1, "update": 1, "delete": 1, "replace": 2, "forget": 1, "forget_and_create": 2}
    assert destructive == ["delete r.4", "forget r.7", "forget_and_create r.8", "forget_and_create r.9", "replace r.5", "replace r.6"]
    with pytest.raises(SystemExit, match="which cap-deploy doesn't know"):
        kit["deploy"].terraform_summary({"resource_changes": [{"address": "r.x", "change": {"actions": ["move"]}}]})


def test_a_state_endpoint_without_a_host_is_refused(kit, tools, tmp_path):
    with pytest.raises(SystemExit, match="has no host"):
        deploy_run(kit, tools, "--stages", "terraform", runner=Runner(values(kit["commit"]), endpoint={"status": {}}), work_root=tmp_path)


def test_a_reply_that_cannot_be_read_stops_the_run(kit, tools, tmp_path):
    class Garbled(Runner):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[:2] == ["terraform", "show"]:
                self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
                return 0, "not json", ""
            return super().__call__(cmd, env, cwd, stdin)

    with pytest.raises(SystemExit, match="the plan can't be read"):
        deploy_run(kit, tools, "--stages", "terraform", runner=Garbled(values(kit["commit"])), work_root=tmp_path)

    class GarbledEndpoint(Runner):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[:3] == ["databricks", "postgres", "get-endpoint"]:
                return 0, "<html>sign in</html>", ""
            return super().__call__(cmd, env, cwd, stdin)

    (tmp_path / "w2").mkdir()
    with pytest.raises(SystemExit, match="postgres get-endpoint gave no JSON"):
        deploy_run(kit, tools, "--stages", "terraform", runner=GarbledEndpoint(values(kit["commit"])), work_root=tmp_path / "w2")


# PR-2a-3a: bootstrap mode, core only.

CORE = {"resources.schemas.cap_gateway": "create", "resources.volumes.clients": "create", "resources.postgres_projects.tfstate": "create"}
CREATED = {k: "skip" for k in CORE}


def bootstrap(kit, tools, tmp_path, plans, **kwargs):
    runner = kwargs.pop("runner", None) or Runner(boot_values(kit["commit"]), plans={"core": plans})
    return deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core", runner=runner, work_root=tmp_path, **kwargs)


def core_calls(runner):
    return [c for c in runner.calls if c["cwd"].name == "core"]


def test_bootstrap_deploys_the_plan_it_checked_then_replans_to_nothing(kit, tools, tmp_path, capsys):
    first = bundle_plan_json(CORE, first=True)
    rc, runner, client = bootstrap(kit, tools, tmp_path, [first, bundle_plan_json(CREATED)])

    assert rc == 0
    calls = core_calls(runner)
    assert [c["cmd"][2:-2] for c in calls] == [["validate", "--strict"], ["plan", "-o", "json"],
                                               ["deploy", "--plan", calls[2]["cmd"][4]], ["plan", "-o", "json"]]
    assert all(c["cmd"][-2:] == ["-t", "dev"] for c in calls)
    assert runner.deployed == [("core", first + "\n")]  # the saved plan it checked, byte for byte, not a new one
    assert not any(flag in c["cmd"] for c in runner.calls for flag in ("--auto-approve", "--force-lock"))
    assert len({tuple(sorted((k, v) for k, v in c["env"].items() if k != "DATABRICKS_TOKEN")) for c in calls}) == 1  # one environment
    assert [c["env"]["DATABRICKS_TOKEN"] for c in calls] == client.minted  # a token per command
    out = capsys.readouterr().out
    assert '"step": "core_replan", "t"' in out and '"plan": {"skip": 3}, "changes": []' in out
    assert '"plan": {"create": 3}' in out and not list(tmp_path.iterdir())  # the work folder, saved plan included, is removed


def test_a_bootstrap_with_nothing_to_create_deploys_nothing(kit, tools, tmp_path, capsys):
    rc, runner, _ = bootstrap(kit, tools, tmp_path, [bundle_plan_json(CREATED)])

    assert rc == 0 and runner.deployed == []
    assert [c["cmd"][2] for c in core_calls(runner)] == ["validate", "plan"]  # no deploy, no re-plan
    assert '"step": "core_deploy", "t"' in capsys.readouterr().out


@pytest.mark.parametrize("key, entry", [
    ("resources.jobs.cap_harbor_regression", "delete"),
    ("resources.apps.cap_admin", "recreate"),
    ("resources.sql_warehouses.cap_evals", "delete"),
    ("resources.experiments.cap_evals", "recreate"),  # gap 33's recreate
    ("resources.model_services.coding_default", "delete"),
    ("resources.alerts.canary_missing", "recreate"),
    ("resources.schemas.cap_evals", {"action": "delete", "state_only": True}),
    ("resources.volumes.clients", {"action": "delete", "gone": True}),
    ("resources.model_services.coding_fast", "update"),
    ("resources.sql_warehouses.cap_evals", "update_id"),
    ("resources.apps.cap_admin", "resize"),
])
def test_a_bootstrap_refuses_any_plan_that_does_more_than_create_before_deploying(kit, tools, tmp_path, key, entry):
    plan = bundle_plan_json({**CORE, key: entry})
    runner = Runner(boot_values(kit["commit"]), plans={"core": [plan]})
    with pytest.raises(SystemExit, match=re.escape(key)) as refused:
        bootstrap(kit, tools, tmp_path, None, runner=runner)

    assert "a bootstrap's plan only creates. Unexpected: " in str(refused.value)
    assert "resources.schemas.cap_gateway" not in str(refused.value)  # only what isn't a create is named
    assert runner.deployed == [] and [c["cmd"][2] for c in core_calls(runner)] == ["validate", "plan"]
    assert not list(tmp_path.iterdir())


def test_a_replan_that_isnt_all_skip_fails_the_stage_naming_it(kit, tools, tmp_path, capsys):
    rc, runner, _ = bootstrap(kit, tools, tmp_path, [bundle_plan_json(CORE), bundle_plan_json({**CREATED, "resources.volumes.clients": "update"})])

    assert rc == 1
    out = capsys.readouterr().out
    assert '"changes": ["update resources.volumes.clients"]' in out and '"failed": "core_replan"' in out


@pytest.mark.parametrize("plans, fail, failed", [
    ([bundle_plan_json(CORE)], ("core", "deploy"), "core_deploy"),
    ([bundle_plan_json(CORE), None], None, "core_replan"),
])
def test_a_failed_deploy_or_replan_stops_the_run_and_leaves_no_saved_plan(kit, tools, tmp_path, capsys, plans, fail, failed):
    runner = Runner(boot_values(kit["commit"]), plans={"core": plans}, fail=fail)
    rc, runner, client = bootstrap(kit, tools, tmp_path, None, runner=runner)

    assert rc == 1
    out = capsys.readouterr().out
    assert f'"failed": "{failed}"' in out and not any(t in out for t in client.minted)
    assert not list(tmp_path.iterdir())
    if failed == "core_deploy":
        assert [c["cmd"][2] for c in core_calls(runner)] == ["validate", "plan", "deploy"]  # no re-plan after a failed deploy


def test_a_plan_is_never_printed_only_its_keys_and_actions(kit, tools, tmp_path, capsys):
    secret = "remote-state-VALUE-never-shown"
    plan = bundle_plan_json({"resources.schemas.cap_gateway": {"action": "update", "remote_state": {"comment": secret},
                                                                "changes": {"comment": {"action": "update", "old": secret, "new": "x"}}}})
    rc, _, _ = deploy_run(kit, tools, "--stages", "core", runner=Runner(values(kit["commit"]), plans={"core": [plan]}), work_root=tmp_path)

    out = capsys.readouterr().out
    assert rc == 0 and secret not in out and '"changes": ["update resources.schemas.cap_gateway"]' in out
    with pytest.raises(SystemExit) as refused:
        bootstrap(kit, tools, tmp_path, [plan])
    assert secret not in str(refused.value) + capsys.readouterr().out


# PR-2a-3a-2: admin's bootstrap, after core.

ADMIN = {"resources.apps.cap_admin": "create", "resources.apps.cap_admin.permissions": "create"}


def test_bootstrap_of_core_and_admin_deploys_each_in_order(kit, tools, tmp_path):
    runner = Runner(admin_values(kit["commit"]), plans={"core": [bundle_plan_json(CREATED)],
                                                   "admin": [bundle_plan_json(ADMIN), bundle_plan_json({k: "skip" for k in ADMIN})]})
    rc, runner, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "admin,core", runner=runner, work_root=tmp_path)

    assert rc == 0
    assert [(c["cwd"].name, c["cmd"][2]) for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]] == [
        ("core", "validate"), ("core", "plan"),  # core has nothing to create: no deploy
        ("admin", "validate"), ("admin", "plan"), ("admin", "deploy"), ("admin", "plan")]
    assert runner.deployed == [("admin", bundle_plan_json(ADMIN) + "\n")]
    admin = [c for c in runner.calls if c["cwd"].name == "admin"]
    assert set(admin[0]["env"]) == BUNDLE_KEYS | {f"BUNDLE_VAR_{k}" for k in admin_values(kit["commit"])["vars"]["admin"]}
    assert not list(tmp_path.iterdir())


def test_a_non_create_in_admin_stops_before_admins_deploy(kit, tools, tmp_path):
    runner = Runner(boot_values(kit["commit"]), plans={"core": [bundle_plan_json(CORE), bundle_plan_json(CREATED)],
                                                        "admin": [bundle_plan_json({**ADMIN, "resources.apps.cap_admin": "update"})]})
    with pytest.raises(SystemExit, match=re.escape("admin: a bootstrap's plan only creates")):
        deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin", runner=runner, work_root=tmp_path)

    assert [b for b, _ in runner.deployed] == ["core"]  # core went first and deployed; admin's deploy never ran
    assert not list(tmp_path.iterdir())


def admin_values(commit):
    v = boot_values(commit)
    v["vars"]["admin"].update(kit_folder=KIT_FOLDER, environment="dev")
    return v


def test_bootstrap_reads_the_app_back_after_admins_stage(kit, tools, tmp_path, capsys):
    runner = Runner(admin_values(kit["commit"]), plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]})
    rc, runner, client = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin", runner=runner, work_root=tmp_path)

    assert rc == 0
    get = [c for c in runner.calls if c["cmd"][:3] == ["databricks", "apps", "get"]]
    assert len(get) == 1 and get[0]["cmd"] == ["databricks", "apps", "get", "cap-admin", "-o", "json"]
    assert get[0]["env"]["DATABRICKS_TOKEN"] == client.minted[-1] and not any(k.startswith("BUNDLE_VAR_") for k in get[0]["env"])
    assert '"step": "admin_app", "t"' in capsys.readouterr().out


@pytest.mark.parametrize("app, why", [
    ({**APP, "active_deployment": None}, "no deployment: its first code deploy failed, and the plan is all skip"),
    ({**APP, "compute_status": {"state": "STOPPED"}}, "stopped"),
    ({**APP, "active_deployment": {"status": {"state": "FAILED"}, "source_code_path": APP["active_deployment"]["source_code_path"]}},
     "its deployment failed"),
    ({**APP, "active_deployment": {"status": {"state": "SUCCEEDED"}, "source_code_path": "/Workspace/Users/someone/app"}},
     "running someone else's source"),
    (None, "no app"),
])
def test_an_app_not_running_the_bundles_deployment_fails_the_bootstrap_even_with_nothing_to_create(kit, tools, tmp_path, capsys, app, why):
    runner = Runner(admin_values(kit["commit"]), app=app,
                    plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]})
    rc, runner, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin", runner=runner, work_root=tmp_path)

    assert rc == 1, why
    out = capsys.readouterr().out
    assert '"failed": "admin_app"' in out and runner.deployed == []


def test_plan_mode_never_reads_the_app(kit, tools, tmp_path):
    _, runner, _ = deploy_run(kit, tools, "--stages", "core,admin", runner=Runner(values(kit["commit"]), app=None), work_root=tmp_path)
    assert not any(c["cmd"][:2] == ["databricks", "apps"] for c in runner.calls)


def test_the_apps_name_and_source_are_the_admin_bundles(kit):
    app = (REPO / "bundles/admin/resources/app.yml").read_text()
    assert f"\n      name: {kit['deploy'].ADMIN_APP}\n" in app and "\n      source_code_path: ../app\n" in app
    assert kit["deploy"].ADMIN_APP_SOURCE == "files/app"
    root = (REPO / "bundles/admin/databricks.yml").read_text()
    assert "root_path: ${var.kit_folder}/.bundle/${bundle.name}/${var.environment}" in root and "name: cap-admin" in root


@pytest.mark.parametrize("env, reported, ok", [("prod", "prod", True), ("prod", "dev", False)])
def test_the_read_back_expects_the_environments_own_bundle_root(kit, tools, tmp_path, env, reported, ok):
    """A kit environment's root path ends in its own name (bundles/admin's kit target), so prod's app must run prod's source."""
    v = admin_values(kit["commit"])
    v["vars"]["admin"]["environment"] = env
    app = {**APP, "active_deployment": {"status": {"state": "SUCCEEDED"},
                                        "source_code_path": f"/Workspace/Users/ci/.bundle/cap-admin/{reported}/files/app"}}
    runner = Runner(v, app=app, plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]})
    rc, _, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin", runner=runner, work_root=tmp_path)
    assert rc == (0 if ok else 1)


# PR-2a-3b: the terraform stage's bootstrap.

def tf_show(**actions):
    """A `terraform show -json` with each address's actions (create, read, no-op, update, delete, ...)."""
    names = {"create": ["create"], "read": ["read"], "noop": ["no-op"], "update": ["update"], "delete": ["delete"],
             "replace": ["delete", "create"], "forget": ["forget"]}
    return {"resource_changes": [{"address": a.replace("__", "."), "change": {"actions": names[k]}} for a, k in actions.items()],
            "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": CATALOG_USERS}}}}


FIRST = tf_show(databricks_sql_table__harbor_trials="create", databricks_sql_table__ci_runs="create", databricks_grant__catalog_ci="create",
                data__databricks_group__admins="read")


def tf_bootstrap(kit, tools, tmp_path, client=None, **runner):
    r = Runner(admin_values(kit["commit"]), plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]},
               **runner)
    return deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin,terraform", runner=r, client=client, work_root=tmp_path)


def tf_calls(runner):
    return [c for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]]


def test_bootstrap_applies_the_terraform_plan_it_checked_then_plans_to_nothing(kit, tools, tmp_path, capsys):
    rc, runner, client = tf_bootstrap(kit, tools, tmp_path, shows=[FIRST], tf_plans=[2, 0])

    assert rc == 0
    calls = tf_calls(runner)
    assert [c["cmd"][1] for c in calls] == ["init", "plan", "show", "apply", "plan"]
    saved = next(a for a in calls[1]["cmd"] if a.startswith("-out=")).removeprefix("-out=")
    assert calls[3]["cmd"][-1] == saved and calls[2]["cmd"][-1] == saved  # the saved plan it showed is the one applied
    assert not any(a.startswith("-out=") for a in calls[4]["cmd"]) and "-detailed-exitcode" in calls[4]["cmd"]
    assert len({c["env"]["PGPASSWORD"] for c in calls}) == len(calls)  # a Lakebase credential per command
    assert all(c["env"]["TF_VAR_ci_token"] == c["env"]["DATABRICKS_TOKEN"] for c in calls)  # the apply gets the ephemeral token again
    assert not any(secret in " ".join(c["cmd"]) for c in calls for secret in [*client.minted, *runner.credentials])
    out = capsys.readouterr().out
    assert '"step": "terraform_apply", "t"' in out and '"step": "terraform_final_plan", "t"' in out and not list(tmp_path.iterdir())
    assert ('"changes": ["create databricks_grant.catalog_ci", "create databricks_sql_table.ci_runs", '
            '"create databricks_sql_table.harbor_trials", "read data.databricks_group.admins"]') in out  # by address, for the removal list


@pytest.mark.parametrize("kind", ["update", "delete", "replace", "forget"])
def test_a_terraform_plan_that_does_more_than_create_is_refused_before_the_apply(kit, tools, tmp_path, kind):
    show = tf_show(databricks_grant__catalog_ci="create", databricks_sql_table__harbor_trials=kind)
    with pytest.raises(SystemExit, match=re.escape("databricks_sql_table.harbor_trials")) as refused:
        tf_bootstrap(kit, tools, tmp_path, shows=[show], tf_plans=[2])
    assert "a bootstrap's plan only creates" in str(refused.value) and "catalog_ci" not in str(refused.value)


def test_a_terraform_plan_with_nothing_to_create_applies_nothing(kit, tools, tmp_path, capsys):
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, shows=[tf_show(data__databricks_group__admins="read", databricks_grant__a="noop")],
                                 tf_plans=[0, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)] == ["init", "plan", "show", "plan"]  # still the final plan
    assert '"skipped": "nothing to create"' in capsys.readouterr().out


def test_nothing_to_create_still_needs_a_final_plan_with_no_changes(kit, tools, tmp_path):
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, shows=[tf_show(data__databricks_group__admins="read")], tf_plans=[2, 2])
    assert rc == 1


def test_a_failed_apply_gets_one_creates_only_retry(kit, tools, tmp_path, capsys):
    retry = tf_show(databricks_sql_table__harbor_trials="create", databricks_sql_table__ci_runs="create", databricks_grant__catalog_ci="noop",
                    data__databricks_group__admins="read")
    rc, runner, client = tf_bootstrap(kit, tools, tmp_path, shows=[FIRST, retry], tf_plans=[2, 2, 0], applies=[1, 0])

    assert rc == 0
    calls = tf_calls(runner)
    assert [c["cmd"][1] for c in calls] == ["init", "plan", "show", "apply", "plan", "show", "apply", "plan"]
    retry_file = next(a for a in calls[4]["cmd"] if a.startswith("-out=")).removeprefix("-out=")
    assert calls[6]["cmd"][-1] == retry_file != calls[3]["cmd"][-1]  # the retry applies its own saved plan
    out = capsys.readouterr().out
    assert '"changes": ["create databricks_sql_table.ci_runs", "create databricks_sql_table.harbor_trials"]' in out
    assert "statement failed to execute" in out and not any(c in out for c in runner.credentials)  # the error shown, no credential


@pytest.mark.parametrize("retry, named", [
    (tf_show(databricks_sql_table__harbor_trials="create", databricks_sql_table__other="create"), "create databricks_sql_table.other"),
    (tf_show(databricks_sql_table__harbor_trials="update"), "update databricks_sql_table.harbor_trials"),
])
def test_a_retry_that_does_more_than_the_first_plans_creates_is_refused(kit, tools, tmp_path, retry, named):
    with pytest.raises(SystemExit, match=re.escape(named)):
        tf_bootstrap(kit, tools, tmp_path, shows=[FIRST, retry], tf_plans=[2, 2], applies=[1])


@pytest.mark.parametrize("plans, applies, why", [([2, 2, 2], [1, 1], "a second failed apply: one retry only"),
                                                  ([2, 2], [0], "a final plan with changes")])
def test_the_terraform_bootstrap_fails_after_one_retry_or_on_a_final_plan_with_changes(kit, tools, tmp_path, plans, applies, why):
    shows = [FIRST, tf_show(databricks_sql_table__harbor_trials="create")]
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, shows=shows, tf_plans=plans, applies=applies)
    assert rc == 1, why
    assert [c["cmd"][1] for c in tf_calls(runner)].count("apply") == len(applies)


def test_a_retry_replaces_only_this_runs_own_tainted_creates(kit, tools, tmp_path, capsys):
    """A provider that saved a partial object on a failed create leaves it tainted, and the retry plans a replace at that address."""
    retry = tf_show(databricks_sql_table__harbor_trials="replace", databricks_sql_table__ci_runs="noop")
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, shows=[FIRST, retry], tf_plans=[2, 2, 0], applies=[1, 0])
    assert rc == 0 and '"changes": ["replace databricks_sql_table.harbor_trials"]' in capsys.readouterr().out
    with pytest.raises(SystemExit, match=re.escape("replace databricks_grant.other")):
        tf_bootstrap(kit, tools, tmp_path, shows=[FIRST, tf_show(databricks_grant__other="replace")], tf_plans=[2, 2], applies=[1])


def test_a_retry_with_nothing_left_to_create_applies_nothing(kit, tools, tmp_path):
    retry = tf_show(databricks_sql_table__harbor_trials="noop", data__databricks_group__admins="read")
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, shows=[FIRST, retry], tf_plans=[2, 0, 0], applies=[1])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)].count("apply") == 1


# Query history's FAILED statements after a failed apply (gap 82): the provider says only "statement failed to execute: FAILED".
FAILED_CREATE = {"statement_type": "REPLACE", "status": "FAILED",
                 "query_text": "CREATE OR REPLACE TABLE `c`.`cap_obs`.`ci_runs` (marker_column_xyz STRING) USING DELTA",
                 "error_message": "[UC_HIVE_METASTORE_DISABLED_EXCEPTION] The operation attempted to use Hive Metastore.\nsecond_line_xyz"}
UNCLASSED = {"statement_type": "CREATE", "query_text": "CREATE VIEW `c`.`cap_obs`.`v` AS SELECT 1",
             "error_message": "Something went wrong.\nsecond_line_xyz"}
RETRY = tf_show(databricks_sql_table__harbor_trials="create", databricks_sql_table__ci_runs="create")


def steps(out, name):
    return [json.loads(line) for line in out.splitlines() if line.startswith("{") and f'"step": "{name}"' in line]


def history_calls(client):
    return [c for c in client.api_client.calls if c[1] == "/api/2.0/sql/history/queries"]


@pytest.fixture
def clock(kit, monkeypatch):
    """cap-deploy's now_ms as a counter (1000, 1001, ...), which the fake runner also ticks when Terraform applies: each apply's
    start, its run and each read's end are told apart, so a start taken after the apply shows (the verifier, #228)."""
    ticks = iter(range(1000, 10**6))
    monkeypatch.setattr(kit["deploy"], "now_ms", lambda: next(ticks))
    run = Runner.__call__

    def ticking(self, cmd, env, cwd, stdin=""):
        if cmd[:2] == ["terraform", "apply"]:
            kit["deploy"].now_ms()
        return run(self, cmd, env, cwd, stdin)
    monkeypatch.setattr(Runner, "__call__", ticking)


def test_a_failed_apply_shows_the_warehouses_errors_and_never_the_statement(kit, tools, tmp_path, capsys, clock):
    client = Client()
    client.api_client.history = [[FAILED_CREATE, UNCLASSED]]
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST, RETRY], tf_plans=[2, 2, 0], applies=[1, 0])

    assert rc == 0  # the retry still runs and makes the tables
    out = capsys.readouterr().out
    [shown] = steps(out, "terraform_failed_statements")
    assert shown["ok"] and shown["count"] == 2 and "more" not in shown and "note" not in shown
    assert shown["statements"] == [
        {"type": "REPLACE", "object": "`c`.`cap_obs`.`ci_runs`", "error": "UC_HIVE_METASTORE_DISABLED_EXCEPTION"},  # the class alone
        {"type": "CREATE", "object": "`c`.`cap_obs`.`v`", "message": "Something went wrong."}]  # no class: the first line
    assert "marker_column_xyz" not in out and "second_line_xyz" not in out  # never the statement's text, nor an error's later lines
    [(_, _, query, _)] = history_calls(client)
    assert {k: query[k] for k in ("filter_by.user_ids", "filter_by.statuses")} == {"filter_by.user_ids": CI_ID,
                                                                                  "filter_by.statuses": "FAILED"}  # cap-ci's own
    assert "filter_by.warehouse_ids" not in query  # Terraform's warehouse is kit.yaml's top-level one, not a bundle's
    # from before the first apply ran (the clock's first tick; Terraform's apply is the second) to the read (its third)
    assert (query["filter_by.query_start_time_range.start_time_ms"], query["filter_by.query_start_time_range.end_time_ms"]) == (1000, 1002)


def test_a_failed_retry_reads_query_history_again_from_its_own_start(kit, tools, tmp_path, capsys, clock):
    client = Client()
    client.api_client.history = [[FAILED_CREATE]]
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST, RETRY], tf_plans=[2, 2], applies=[1, 1])

    assert rc == 1 and len(steps(capsys.readouterr().out, "terraform_failed_statements")) == 2
    windows = [(c[2]["filter_by.query_start_time_range.start_time_ms"], c[2]["filter_by.query_start_time_range.end_time_ms"])
               for c in history_calls(client)]
    assert windows == [(1000, 1002), (1003, 1005)]  # each read starts before its own apply ran


def test_a_successful_apply_reads_no_query_history(kit, tools, tmp_path, capsys):
    client = Client()
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST], tf_plans=[2, 0])
    assert rc == 0 and history_calls(client) == [] and not steps(capsys.readouterr().out, "terraform_failed_statements")


class NoCredentialAt(Runner):
    """A Runner whose n-th Lakebase credential is refused: Terraform's command then never runs."""

    def __init__(self, *args, refuse_at, **kwargs):
        super().__init__(*args, **kwargs)
        self.asked, self.refuse_at = 0, refuse_at

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[:3] == ["databricks", "postgres", "generate-database-credential"]:
            self.asked += 1
            if self.asked == self.refuse_at:
                self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
                return 1, "", "no credential"
        return super().__call__(cmd, env, cwd, stdin)


def test_an_apply_terraform_never_ran_reads_no_query_history(kit, tools, tmp_path):
    client = Client()
    r = NoCredentialAt(admin_values(kit["commit"]), plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json(
        {k: "skip" for k in ADMIN})]}, shows=[FIRST, RETRY], tf_plans=[2, 2, 0], applies=[0], refuse_at=4)  # init, plan, show, apply
    rc, _, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin,terraform", runner=r, client=client,
                          work_root=tmp_path)
    # the first apply never ran Terraform, so nothing is read; the retry ran it, and succeeded
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(r)].count("apply") == 1 and history_calls(client) == []


@pytest.mark.parametrize("trouble, reason", [
    ("refused", "query history can't be read: PermissionDenied"),
    ("a list", "query history can't be read: AttributeError"),  # a page of the wrong shape: shown by class, the run goes on
    ("an entry that isn't a mapping", "query history can't be read: AttributeError"),
    ("no user ID", "this run's user ID can't be read, so query history isn't read"),
])
def test_query_history_that_cant_be_read_is_shown_by_class_and_the_retry_goes_on(kit, tools, tmp_path, capsys, trouble, reason):
    from databricks.sdk.errors import PermissionDenied

    client = Client()
    if trouble == "refused":
        client.api_client.refuse = {"HISTORY": PermissionDenied("a response body naming body_text_xyz")}
    elif trouble == "a list":
        client.api_client.do_history = lambda: [FAILED_CREATE]
    elif trouble == "an entry that isn't a mapping":
        client.api_client.history = [["not a mapping"]]
    else:
        client.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name=CI, id=None))
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST, RETRY], tf_plans=[2, 2, 0], applies=[1, 0])

    assert rc == 0
    out = capsys.readouterr().out
    [shown] = steps(out, "terraform_failed_statements")
    assert shown == {**shown, "ok": False, "reason": reason} and "body_text_xyz" not in out
    if trouble == "no user ID":
        assert history_calls(client) == []  # never unfiltered


def test_none_found_reads_once_and_says_the_failure_may_not_be_a_statements(kit, tools, tmp_path, capsys):
    client = Client()
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST, RETRY], tf_plans=[2, 2, 0], applies=[1, 0])

    assert rc == 0 and len(history_calls(client)) == 1  # no second read, no wait
    [shown] = steps(capsys.readouterr().out, "terraform_failed_statements")
    assert shown["count"] == 0 and shown["note"].startswith("none: the failure may not be a SQL statement's")


def test_a_full_page_says_there_were_more(kit, tools, tmp_path, capsys):
    client = Client()
    client.api_client.history = [[FAILED_CREATE]]
    client.api_client.more = True
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST, RETRY], tf_plans=[2, 2, 0], applies=[1, 0])
    assert rc == 0 and steps(capsys.readouterr().out, "terraform_failed_statements")[0]["more"] is True


# PR-2a-3b-2: telemetry and evals after Terraform.

def test_bootstrap_of_every_stage_runs_each_in_order(kit, tools, tmp_path):
    tele = {"resources.dashboards.t0": "create", "resources.alerts.freshness": "create"}
    ev = {"resources.jobs.cap_harbor_regression": "create", "resources.dashboards.evals": "create"}
    runner = Runner(admin_values(kit["commit"]), shows=[tf_show(databricks_grant__a="noop")], tf_plans=[0, 0],
                    plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})],
                           "telemetry": [bundle_plan_json(tele), bundle_plan_json({k: "skip" for k in tele})],
                           "evals": [bundle_plan_json(ev), bundle_plan_json({k: "skip" for k in ev})]})
    rc, runner, _ = deploy_run(kit, tools, "--mode", "bootstrap", runner=runner, work_root=tmp_path)  # the default: every stage

    assert rc == 0
    order = [c["cwd"].name if c["cmd"][0] == "databricks" else "terraform" for c in runner.calls
             if c["cmd"][:2] == ["databricks", "bundle"] or (c["cmd"][0] == "terraform" and "console" not in c["cmd"])]
    assert [o for i, o in enumerate(order) if i == 0 or o != order[i - 1]] == ["core", "admin", "terraform", "telemetry", "evals"]
    assert [b for b, _ in runner.deployed] == ["telemetry", "evals"]  # core, admin and Terraform had nothing to create


def test_a_refusal_names_the_first_unexpected_change_before_the_list(kit, tools, tmp_path):
    plan = bundle_plan_json({**CORE, "resources.volumes.a": "update", "resources.volumes.b": "delete"})
    with pytest.raises(SystemExit) as refused:
        bootstrap(kit, tools, tmp_path, [plan])
    assert "Unexpected: update resources.volumes.a (and 1 more). All of them: update resources.volumes.a; delete resources.volumes.b" in \
        str(refused.value)


# The one-shot rule (PR-2a-3c): one release per install, by the kit folder's install record.

def record(kit, **over) -> bytes:
    """An install record. It pins the approvals table already (PR-2b-3a), as one of this release's would: `approvals_table_id=None`
    leaves the pin out, for a record from before it."""
    r = {"environment": "dev", "release": kit["anchor"], "commit": kit["commit"], "status": "started", "started_at": "2026-11-23T10:00:00Z",
         "finished_at": None, "approvals_table_id": TABLE_ID, **over}
    r = {k: v for k, v in r.items() if not (k == "approvals_table_id" and v is None)}
    return (json.dumps(r, indent=2, sort_keys=True) + "\n").encode()


OTHER_RELEASE = "f" * 64


def installed(kit):
    """A runner for a bootstrap on an environment that has everything: every bundle plan all skip, Terraform without changes, the app
    running the bundle's deployment."""
    return Runner(admin_values(kit["commit"]), shows=[tf_show(databricks_grant__a="noop")], tf_plans=[0, 0])


def boot(kit, tools, tmp_path, workspace, *stages, runner=None):
    """A bootstrap of every stage, or of `stages`, with the install record kept in `workspace`; each command the runner runs is counted
    so a write's place among them shows."""
    runner = runner or installed(kit)
    workspace.seen = lambda: len(runner.calls)
    args = ["--mode", "bootstrap", *(["--stages", ",".join(stages)] if stages else [])]
    return deploy_run(kit, tools, *args, runner=runner, client=Client(workspace=workspace), work_root=tmp_path)


def stage_commands(runner):
    return [c for c in runner.calls if not (c["cmd"][0] == "terraform" and "console" in c["cmd"])]


def test_a_first_bootstrap_records_its_release_before_any_stage_and_finishes_it_after_the_last(kit, tools, tmp_path):
    ws = Workspace()
    rc, runner, _ = boot(kit, tools, tmp_path, ws)

    assert rc == 0
    console = [i for i, c in enumerate(runner.calls) if c["cmd"][0] == "terraform" and "console" in c["cmd"]]
    assert console == [0] and ws.writes[0] == (RECORD_AT, False, 1)  # after the values were read, before any stage's first command
    assert len(ws.writes) == 3 and ws.writes[1][:2] == (RECORD_AT, True)  # the approvals table's pin, after Terraform (PR-2b-3a)
    assert ws.writes[2] == (RECORD_AT, True, len(runner.calls))  # after the last
    assert json.loads(ws.files[RECORD_AT])["approvals_table_id"] == TABLE_ID
    assert ("mkdirs", f"{KIT_FOLDER}/.cap-deploy") in ws.calls
    assert {c[2] for c in ws.calls if c[0] == "export"} == {"AUTO"} and {c[2] for c in ws.calls if c[0] == "import"} == {"RAW"}
    final = json.loads(ws.files[RECORD_AT])
    assert {k: final[k] for k in ("environment", "release", "commit", "status")} == \
        {"environment": "dev", "release": kit["anchor"], "commit": kit["commit"], "status": "finished"}
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", final["started_at"]) and final["finished_at"] >= final["started_at"]


@pytest.mark.parametrize("status, writes", [("started", 1), ("finished", 0)])
def test_a_bootstrap_of_the_recorded_release_goes_on(kit, tools, tmp_path, status, writes):
    before = record(kit, status=status, finished_at="2026-11-23T11:00:00Z" if status == "finished" else None)
    ws = Workspace({RECORD_AT: before})
    rc, _, _ = boot(kit, tools, tmp_path, ws)

    assert rc == 0 and len(ws.writes) == writes and json.loads(ws.files[RECORD_AT])["status"] == "finished"
    if status == "finished":
        assert ws.files[RECORD_AT] == before  # a finished record is left as it is
    else:
        assert json.loads(ws.files[RECORD_AT])["started_at"] == "2026-11-23T10:00:00Z"  # finishing keeps when it started


# PR-4b-3: the bootstrap notebook's reopen re-points a started record to another release and appends what it named.
REOPENED = [{"release": OTHER_RELEASE, "commit": "e" * 40, "at": "2026-11-24T06:00:00Z", "by": "admin@example.invalid"}]


def test_a_re_pointed_record_goes_on_and_finishing_it_keeps_what_it_named_before(kit, tools, tmp_path, capsys):
    ws = Workspace({RECORD_AT: record(kit, reopened_from=REOPENED)})
    rc, _, _ = boot(kit, tools, tmp_path, ws)

    final = json.loads(ws.files[RECORD_AT])
    assert rc == 0 and final["status"] == "finished" and final["reopened_from"] == REOPENED and final["release"] == kit["anchor"]
    steps = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    assert [s.get("reopened") for s in steps if s["step"] == "install_record"] == [1, None]  # shown when read, then finished


def test_a_re_pointed_record_still_refuses_another_release(kit, tools, tmp_path):
    before = record(kit, release=OTHER_RELEASE, reopened_from=REOPENED)
    ws = Workspace({RECORD_AT: before})
    runner = installed(kit)
    with pytest.raises(SystemExit, match="reopen mode"):
        boot(kit, tools, tmp_path, ws, runner=runner)
    assert stage_commands(runner) == [] and ws.files[RECORD_AT] == before


def test_a_resume_that_doesnt_reach_the_last_stage_leaves_the_record_as_it_is(kit, tools, tmp_path):
    before = record(kit)
    ws = Workspace({RECORD_AT: before})
    rc, _, _ = boot(kit, tools, tmp_path, ws, "core", "admin", "terraform", "telemetry")

    assert rc == 0 and ws.writes == [] and ws.files[RECORD_AT] == before


def test_a_first_bootstrap_of_some_stages_records_it_started_only(kit, tools, tmp_path):
    ws = Workspace()
    rc, _, _ = boot(kit, tools, tmp_path, ws, "core")

    assert rc == 0 and len(ws.writes) == 1 and json.loads(ws.files[RECORD_AT])["status"] == "started"


@pytest.mark.parametrize("over, message", [
    ({"release": OTHER_RELEASE}, f"environment dev's install was started by release {OTHER_RELEASE}"),
    ({"release": OTHER_RELEASE, "status": "finished", "finished_at": "2026-11-23T11:00:00Z"},
     f"environment dev's install was finished by release {OTHER_RELEASE}"),
    ({"environment": "prod"}, "records environment prod's install, and this run is --env dev: one kit folder holds one bootstrapped"),
])
def test_another_release_or_environment_is_refused_before_any_stage(kit, tools, tmp_path, over, message):
    before = record(kit, **over)
    ws = Workspace({RECORD_AT: before})
    runner = installed(kit)
    with pytest.raises(SystemExit) as refused:
        boot(kit, tools, tmp_path, ws, runner=runner)

    assert message in str(refused.value) and RECORD_AT in str(refused.value)
    if "release" in over:  # a started install is re-pointed (the notebook's reopen), a finished one deleted on purpose
        assert "goes through apply mode" in str(refused.value)
        assert ("re-points the record to it with the bootstrap notebook's reopen mode" if over.get("status") != "finished" else
                f"remove this install first with its own release {OTHER_RELEASE} (--mode remove --discard-history, which deletes its "
                "eval history), then bootstrap the new one") in str(refused.value)
        assert f"deletes {RECORD_AT}" not in str(refused.value)  # deleting the record leaves check 3 counting the install's schemas
        assert ("reopen" in str(refused.value)) is (over.get("status") != "finished")
    assert stage_commands(runner) == [] and ws.writes == [] and ws.files[RECORD_AT] == before


def test_a_failed_or_refused_stage_leaves_the_record_started_and_its_own_release_finishes_it(kit, tools, tmp_path):
    ws = Workspace()
    with pytest.raises(SystemExit, match="a bootstrap's plan only creates"):
        boot(kit, tools, tmp_path, ws, "core", runner=Runner(boot_values(kit["commit"]),
                                                             plans={"core": [bundle_plan_json({"resources.volumes.a": "delete"})]}))
    assert json.loads(ws.files[RECORD_AT])["status"] == "started"

    rc, _, _ = boot(kit, tools, tmp_path, ws, "core", runner=Runner(boot_values(kit["commit"]), fail=("core", "validate")))
    assert rc == 1 and len(ws.writes) == 1 and json.loads(ws.files[RECORD_AT])["status"] == "started"

    started = json.loads(ws.files[RECORD_AT])
    rc, _, _ = boot(kit, tools, tmp_path, ws)
    final = json.loads(ws.files[RECORD_AT])
    assert rc == 0 and final == {**started, "status": "finished", "finished_at": final["finished_at"], "approvals_table_id": TABLE_ID}
    assert final["finished_at"]


def sdk_error(name):
    from databricks.sdk import errors

    return getattr(errors, name)("a response body that is never printed")


@pytest.mark.parametrize("files, fail, message", [
    ({}, {"export": "PermissionDenied"}, "can't be read (PermissionDenied), so which install this is can't be checked"),
    ({RECORD_AT: b"{not json"}, {}, "doesn't decode as JSON"),
    ({RECORD_AT: b"\xff\xfe"}, {}, "doesn't decode as JSON"),
    ({RECORD_AT: b'["a list"]'}, {}, "isn't an install record cap-deploy wrote"),
    ("missing", {}, "isn't an install record cap-deploy wrote"),
    ("extra", {}, "isn't an install record cap-deploy wrote"),
    ("status", {}, "with a status of finished or started"),
    ("history not a list", {}, "reopened_from isn't what the bootstrap notebook's reopen writes"),
    ("history empty", {}, "reopened_from isn't what the bootstrap notebook's reopen writes"),
    ("history entry short", {}, "reopened_from isn't what the bootstrap notebook's reopen writes"),
    ("history entry extra", {}, "reopened_from isn't what the bootstrap notebook's reopen writes"),
    ("history entry not text", {}, "reopened_from isn't what the bootstrap notebook's reopen writes"),
    ({}, {"import": "ResourceAlreadyExists"}, "another run wrote the install record"),
    ({}, {"import": "PermissionDenied"}, "can't be written (PermissionDenied)"),
    ({}, {"mkdirs": "PermissionDenied"}, "can't be written (PermissionDenied)"),
])
def test_a_record_that_cant_be_read_or_written_stops_the_run_before_any_stage(kit, tools, tmp_path, files, fail, message):
    good = json.loads(record(kit))
    files = {"missing": {RECORD_AT: json.dumps({k: v for k, v in good.items() if k != "commit"}).encode()},
             "extra": {RECORD_AT: json.dumps({**good, "note": "x"}).encode()},
             "status": {RECORD_AT: json.dumps({**good, "status": "done"}).encode()},
             "history not a list": {RECORD_AT: json.dumps({**good, "reopened_from": REOPENED[0]}).encode()},
             "history empty": {RECORD_AT: json.dumps({**good, "reopened_from": []}).encode()},
             "history entry short": {RECORD_AT: json.dumps({**good, "reopened_from": [
                 {k: v for k, v in REOPENED[0].items() if k != "by"}]}).encode()},
             "history entry extra": {RECORD_AT: json.dumps({**good, "reopened_from": [{**REOPENED[0], "why": "x"}]}).encode()},
             "history entry not text": {RECORD_AT: json.dumps({**good, "reopened_from": [{**REOPENED[0], "at": 1}]}).encode()},
             }[files] if isinstance(files, str) else files
    ws = Workspace(files, {k: sdk_error(v) for k, v in fail.items()})
    runner = installed(kit)
    with pytest.raises(SystemExit) as refused:
        boot(kit, tools, tmp_path, ws, runner=runner)

    assert message in str(refused.value) and RECORD_AT in str(refused.value)
    assert "response body" not in str(refused.value) and stage_commands(runner) == []


class Swapped(Workspace):
    """A record another run replaces with its own release while this run's stages run."""

    def export(self, path, format=None):
        if self.seen and self.seen() > 1:
            self.files[path] = self.later
        return super().export(path, format)


def test_a_record_that_changed_during_the_run_fails_it(kit, tools, tmp_path, capsys):
    ws = Swapped()
    ws.later = record(kit, release=OTHER_RELEASE)
    rc, _, _ = boot(kit, tools, tmp_path, ws)

    assert rc == 1 and '"failed": "install_record"' in capsys.readouterr().out and len(ws.writes) == 1
    assert ws.files[RECORD_AT] == ws.later


def test_plan_mode_only_reads_the_install_record(kit, tools, tmp_path):
    """It reads the record, for which inputs are installed (PR-2b-3a-2), and writes nothing."""
    client = Client()
    rc, _, _ = deploy_run(kit, tools, runner=Runner(boot_values(kit["commit"])), client=client, work_root=tmp_path)

    assert rc == 0 and client.workspace.calls == [("export", RECORD_AT, "AUTO")]


@pytest.mark.parametrize("folder", [None, "", "Users/ci"])
def test_bootstrap_needs_a_kit_folder_for_its_record(kit, tools, tmp_path, folder):
    v = boot_values(kit["commit"])
    v["vars"]["core"]["kit_folder"] = folder
    runner = Runner(v)
    with pytest.raises(SystemExit, match="kit_folder .* isn't a workspace folder: the install record lives there"):
        boot(kit, tools, tmp_path, Workspace(), "core", runner=runner)
    assert stage_commands(runner) == []


def test_every_client_call_cap_deploy_makes_is_one_the_sdk_has():
    """The fake Client answers only what it was given, but a wrong name in a branch the tests don't reach would pass: each
    client.<service>.<method> in deploy.py must be a WorkspaceClient property and a method of that service's class in the pinned SDK."""
    from databricks.sdk import WorkspaceClient

    calls = set(re.findall(r"\bclient\.(\w+)\.(\w+)\(", (REPO / "ops/cap_kit_ops/deploy.py").read_text()))
    assert {("workspace", "export"), ("workspace", "import_"), ("workspace", "mkdirs")} <= calls
    for service, method in sorted(calls):
        prop = getattr(WorkspaceClient, service, None)
        assert isinstance(prop, property), f"WorkspaceClient has no {service}"
        api = inspect.signature(prop.fget, eval_str=True).return_annotation
        assert callable(getattr(api, method, None)), f"{service} ({api.__name__}) has no {method}"


class NotBase64(Workspace):
    """An export whose content isn't base64."""

    def export(self, path, format=None):
        super().export(path, format)
        return SimpleNamespace(content="not base64!")


class Mangled(Workspace):
    """A write that reads back as something else."""

    def import_(self, path, content=None, format=None, overwrite=None):
        super().import_(path, content, format, overwrite)
        self.files[path] = self.files[path].replace(b'"started"', b'"finished"')


class Deleted(Workspace):
    """A record an admin deletes while this run's stages run."""

    def export(self, path, format=None):
        if self.seen and self.seen() > 1:
            self.files.pop(path, None)
        return super().export(path, format)


def test_content_that_isnt_base64_is_refused(kit, tools, tmp_path):
    with pytest.raises(SystemExit, match="doesn't decode as JSON"):
        boot(kit, tools, tmp_path, NotBase64({RECORD_AT: record(kit)}))


def test_a_record_that_doesnt_read_back_as_written_is_refused_before_any_stage(kit, tools, tmp_path):
    runner = installed(kit)
    with pytest.raises(SystemExit, match="doesn't read back as written"):
        boot(kit, tools, tmp_path, Mangled(), runner=runner)
    assert stage_commands(runner) == []


def test_a_record_deleted_during_the_run_fails_it_and_isnt_written_again(kit, tools, tmp_path, capsys):
    ws = Deleted()
    rc, _, _ = boot(kit, tools, tmp_path, ws)

    assert rc == 1 and '"failed": "install_record"' in capsys.readouterr().out
    assert len(ws.writes) == 1 and RECORD_AT not in ws.files


# A published coding-agent config (PR-2a-3d): imported before the bootstrap's plan, as the quickstart's step 4 does, and replaced.

PUBLISHED = {"name": "coding-agent-configs/cfg-123", "default_agent": "CODING_AGENT_CLAUDE_CODE", "secret-ish": "a model name never printed"}
CONFIG = "restful_resource.coding_agent_config"


def test_a_published_config_not_in_state_is_imported_before_the_plan(kit, tools, tmp_path, capsys):
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], shows=[tf_show(restful_resource__coding_agent_config="noop")],
                                 tf_plans=[0, 0])

    assert rc == 0
    tf = [c["cmd"][1:3] for c in tf_calls(runner)]
    assert tf[:4] == [["init", "-input=false"], ["state", "list"], ["import", "-input=false"], ["plan", "-input=false"]]
    imp = next(c for c in tf_calls(runner) if c["cmd"][1] == "import")
    assert imp["cmd"][-2:] == [CONFIG, json.dumps({"id": "/api/ai-gateway/v2/coding-agent-configs/cfg-123",
                                                  "path": "/api/ai-gateway/v2/coding-agent-configs"})]
    assert imp["env"]["TF_VAR_ci_token"] and imp["env"]["PGPASSWORD"]  # the same token and credential as every terraform command
    out = capsys.readouterr().out
    assert '"step": "terraform_import", "t"' in out and '"id": "cfg-123"' in out and "never printed" not in out


def test_the_imported_config_is_replaced_and_nothing_else_may_be_updated(kit, tools, tmp_path, capsys):
    show = tf_show(restful_resource__coding_agent_config="update", databricks_grant__a="create")
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], shows=[show], tf_plans=[2, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)].count("apply") == 1
    assert '"replaces": "the published coding-agent config with the kit\'s", "imported_now": true' in capsys.readouterr().out

    show = tf_show(restful_resource__coding_agent_config="update", databricks_grant__a="update")
    (tmp_path / "2").mkdir()
    with pytest.raises(SystemExit, match=r"Unexpected: update databricks_grant.a\. All of them: update databricks_grant.a\."):
        tf_bootstrap(kit, tools, tmp_path / "2", configs=[PUBLISHED], shows=[show], tf_plans=[2])


def test_a_config_already_in_state_isnt_imported_again_and_its_update_still_goes(kit, tools, tmp_path, capsys):
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], state=[CONFIG, "databricks_grant.a"],
                                 shows=[tf_show(restful_resource__coding_agent_config="update")], tf_plans=[2, 0])
    assert rc == 0 and "import" not in [c["cmd"][1] for c in tf_calls(runner)]
    assert '"imported_now": false' in capsys.readouterr().out  # a run that imported it and failed before the apply left it there


def test_no_published_config_means_no_state_list_and_no_import(kit, tools, tmp_path):
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, shows=[tf_show(restful_resource__coding_agent_config="create")], tf_plans=[2, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)] == ["init", "plan", "show", "apply", "plan"]


def test_without_an_import_the_configs_update_is_still_the_only_exception(kit, tools, tmp_path):
    with pytest.raises(SystemExit, match=r"Unexpected: delete restful_resource.coding_agent_config"):
        tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], shows=[tf_show(restful_resource__coding_agent_config="delete")],
                     tf_plans=[2])


@pytest.mark.parametrize("configs, message", [
    ([PUBLISHED, {**PUBLISHED, "name": "coding-agent-configs/cfg-456"}], "2 coding-agent configs are published"),
    ([{"default_agent": "x"}], "has no name to import it by"),
])
def test_a_config_listing_cap_deploy_doesnt_know_is_refused(kit, tools, tmp_path, configs, message):
    with pytest.raises(SystemExit, match=message):
        tf_bootstrap(kit, tools, tmp_path, configs=configs, shows=[SHOW], tf_plans=[0, 0])


def test_a_failed_import_stops_the_stage_and_its_credential_isnt_printed(kit, tools, tmp_path, capsys):
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], import_rc=1, shows=[SHOW], tf_plans=[0, 0])
    out = capsys.readouterr().out
    assert rc == 1 and '"failed": "terraform"' in out and not any(c in out for c in runner.credentials)
    assert "plan" not in [c["cmd"][1] for c in tf_calls(runner)]


def test_plan_mode_never_imports(kit, tools, tmp_path):
    runner = Runner(admin_values(kit["commit"]), configs=[PUBLISHED])
    rc, runner, _ = deploy_run(kit, tools, "--stages", "terraform", runner=runner, work_root=tmp_path)
    assert rc == 0 and not [c for c in runner.calls if c["cmd"][:2] in (["terraform", "import"], ["terraform", "state"])]
    assert not [c for c in runner.calls if c["cmd"][:3] == ["databricks", "api", "get"]]


def test_an_update_only_plan_applies_the_config(kit, tools, tmp_path):
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], shows=[tf_show(restful_resource__coding_agent_config="update")],
                                 tf_plans=[2, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)].count("apply") == 1  # no creates, and still applied


def test_the_retry_allows_the_configs_update_and_nothing_more(kit, tools, tmp_path):
    first = tf_show(restful_resource__coding_agent_config="update", databricks_grant__a="create")
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], shows=[first, first], tf_plans=[2, 2, 0], applies=[1, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)].count("apply") == 2

    again = tf_show(restful_resource__coding_agent_config="update", databricks_grant__b="update")
    (tmp_path / "2").mkdir()
    with pytest.raises(SystemExit, match=r"the retry's plan does more than create what the first plan created: update databricks_grant.b$"):
        tf_bootstrap(kit, tools, tmp_path / "2", configs=[PUBLISHED], shows=[first, again], tf_plans=[2, 2], applies=[1])


# remove mode (PR-2a-4): every stage destroyed in reverse, Terraform's kept addresses out of state, the project purged, the record gone.

def remove_values(commit):
    v = values(commit, target="kit")
    for b in v["vars"].values():
        b.update(kit_folder=KIT_FOLDER, environment="prod")
    return v


CORE_INSTALLED = {**UNCHANGED, "resources.postgres_projects.cap_tfstate_project": "skip"}


def remover(kit, **kw):
    """A runner for a removal of an install that has everything: core's plan holds the state project (so it's unbound)."""
    kw.setdefault("plans", {"core": [bundle_plan_json(CORE_INSTALLED)]})
    return Runner(remove_values(kit["commit"]), **kw)


KEPT_HERE = sorted(["restful_resource.coding_agent_config", "databricks_sql_table.harbor_trials", "databricks_group_member.ci_admin",
                    "databricks_grant.catalog_ci", "databricks_access_control_rule_set.eval",
                    'databricks_grant.catalog_users["admin@example.invalid"]', 'databricks_grant.catalog_users["devs"]'])
IN_STATE = ["data.databricks_group.admins", "databricks_grant.gateway_eval", "databricks_entitlements.eval"] + KEPT_HERE
DESTROY = tf_show(databricks_grant__gateway_eval="delete", databricks_entitlements__eval="delete", data__databricks_group__admins="read")


REMOVE_ROOTS = tuple(f"{KIT_FOLDER}/.bundle/cap-{b}/prod" for b in ("evals", "telemetry", "admin", "core"))


def prod_record(kit, **over) -> bytes:
    """Environment prod's install record, of this release: what a removal of prod reads before any stage."""
    return record(kit, environment="prod", **over)


def removal(kit, tools, tmp_path, *args, runner=None, client=None, show=DESTROY, roots=REMOVE_ROOTS):
    """A removal of environment prod (its inputs in a folder, as the bootstrap writes them): never dev, which remove mode refuses. Each
    bundle in `roots` has its root until its destroy; a bundle not in it was never deployed."""
    runner = runner or remover(kit, state=IN_STATE, shows=[show], tf_plans=[2])
    client = client or Client(workspace=Workspace({RECORD_AT: prod_record(kit)}))
    client.workspace.roots = set(roots)
    runner.workspace = client.workspace
    cfg = inputs(tmp_path / f"cfg-{len(list(tmp_path.glob('cfg-*')))}")
    return deploy_run(kit, tools, "--env", "prod", "--config", str(cfg), "--mode", "remove", "--discard-history", *args, runner=runner,
                      client=client, work_root=tmp_path)


def test_remove_runs_every_stage_in_reverse_then_purges_the_project_and_deletes_the_record(kit, tools, tmp_path, capsys):
    rc, runner, client = removal(kit, tools, tmp_path)

    assert rc == 0
    order = [c["cwd"].name if c["cmd"][0] == "databricks" else "terraform" for c in runner.calls
             if c["cmd"][:2] == ["databricks", "bundle"] or (c["cmd"][0] == "terraform" and "console" not in c["cmd"])]
    assert [o for i, o in enumerate(order) if i == 0 or o != order[i - 1]] == ["evals", "telemetry", "terraform", "admin", "core"]
    assert runner.destroyed == ["evals", "telemetry", "admin", "core"] and runner.unbound == [("core", "postgres_projects.cap_tfstate_project")]
    core = [c["cmd"][2:4] for c in runner.calls if c["cwd"].name == "core"]
    assert core.index(["deployment", "unbind"]) < core.index(["destroy", "--auto-approve"])
    tf = [c["cmd"] for c in tf_calls(runner)]
    removed = [c[-1] for c in tf if c[1:3] == ["state", "rm"]]
    assert removed == KEPT_HERE
    plans = [c for c in tf if c[1] == "plan"]
    assert len(plans) == 1 and "-destroy" in plans[0] and [c[1] for c in tf].count("apply") == 1
    assert client.postgres.deletes == [("projects/cap-tfstate", True)] and RECORD_AT not in client.workspace.files
    roots = [c[1] for c in client.workspace.calls if c[0] == "get_status" and "/.bundle/" in c[1]]
    assert list(dict.fromkeys(roots)) == [f"{KIT_FOLDER}/.bundle/cap-{b}/prod" for b in ("evals", "telemetry", "admin", "core")]
    assert all(roots.count(r) == 2 for r in roots)  # each checked before its validate (there) and after its destroy (gone)
    out = capsys.readouterr().out
    assert '"deleted": ["delete resources.jobs.core_thing"]' in out and '"done", ' in out and '"removed": ["evals"' in out


@pytest.mark.parametrize("args, message", [
    (["--mode", "remove"], "Pass --discard-history to say you mean it"),
    (["--mode", "remove", "--discard-history", "--stages", "core"], "--mode remove removes every stage"),
    (["--mode", "bootstrap", "--discard-history"], "--discard-history and --dry-run belong to --mode remove"),
    (["--mode", "plan", "--dry-run"], "--discard-history and --dry-run belong to --mode remove"),
])
def test_remove_is_refused_without_its_flag_or_with_some_stages(kit, tools, tmp_path, args, message):
    runner = Runner(remove_values(kit["commit"]))
    with pytest.raises(SystemExit, match=re.escape(message)):
        deploy_run(kit, tools, *args, runner=runner, work_root=tmp_path)
    assert runner.calls == []  # refused before anything ran


def test_remove_never_runs_on_dev(kit, tools, tmp_path):
    runner = Runner(values(kit["commit"]))  # target dev
    with pytest.raises(SystemExit, match="never runs on the kit's own dev environment"):
        deploy_run(kit, tools, "--mode", "remove", "--discard-history", runner=runner, work_root=tmp_path)
    assert runner.destroyed == [] and not [c for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]]


@pytest.mark.parametrize("kind", ["update", "create", "replace", "forget"])
def test_a_destroy_plan_that_does_more_than_delete_is_refused_and_nothing_after_it_runs(kit, tools, tmp_path, kind):
    show = tf_show(databricks_grant__gateway_eval="delete", databricks_grant__other=kind)
    runner = remover(kit, state=IN_STATE, shows=[show], tf_plans=[2])
    with pytest.raises(SystemExit, match=re.escape("a removal's plan only deletes. Unexpected:")):
        removal(kit, tools, tmp_path, runner=runner)
    assert runner.destroyed == ["evals", "telemetry"] and "apply" not in [c["cmd"][1] for c in tf_calls(runner)]


def test_a_bundle_root_left_behind_stops_the_removal(kit, tools, tmp_path, capsys):
    ws = Workspace({RECORD_AT: prod_record(kit)}, folders=[f"{KIT_FOLDER}/.bundle/cap-telemetry/prod"])
    rc, runner, client = removal(kit, tools, tmp_path, client=Client(workspace=ws))
    assert rc == 1 and runner.destroyed == ["evals", "telemetry"] and '"failed": "telemetry_root"' in capsys.readouterr().out
    assert client.postgres.deletes == [] and RECORD_AT in ws.files


def test_a_resource_left_in_terraforms_state_stops_the_removal(kit, tools, tmp_path, capsys):
    runner = remover(kit, state=IN_STATE, shows=[DESTROY], tf_plans=[2])
    runner.survives = {"databricks_grant.gateway_eval"}
    rc, runner, _ = removal(kit, tools, tmp_path, runner=runner)
    out = capsys.readouterr().out
    assert rc == 1 and '"left": ["databricks_grant.gateway_eval"]' in out and runner.destroyed == ["evals", "telemetry"]


def test_a_data_source_left_in_state_isnt_a_resource(kit, tools, tmp_path):
    runner = remover(kit, state=IN_STATE, shows=[DESTROY], tf_plans=[2])
    runner.survives = {"data.databricks_group.admins"}
    rc, _, _ = removal(kit, tools, tmp_path, runner=runner)
    assert rc == 0


@pytest.mark.parametrize("projects, keep, rc, said", [
    ((), False, 0, '"skipped": "already gone"'),
    (("projects/cap-tfstate",), True, 1, '"reason": "still there after a purged delete"'),
])
def test_the_state_project_is_purged_or_the_removal_fails(kit, tools, tmp_path, capsys, projects, keep, rc, said):
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit)}))
    client.postgres = Postgres(projects=projects, keep=keep)
    got, _, _ = removal(kit, tools, tmp_path, client=client)
    out = capsys.readouterr().out
    assert got == rc and said in out and (RECORD_AT in client.workspace.files) == (rc == 1)  # the record goes only after the project


def test_no_record_is_fine_and_the_removal_still_finishes(kit, tools, tmp_path):
    rc, _, client = removal(kit, tools, tmp_path, client=Client(workspace=Workspace()))
    assert rc == 0 and client.postgres.deletes == [("projects/cap-tfstate", True)]


def test_the_kept_addresses_are_terraforms_prevent_destroy_plus_the_notebooks_two(kit):
    deploy = kit["deploy"]
    protected = set()
    for tf in (REPO / "infra/terraform/workspace").glob("*.tf"):
        text = tf.read_text()
        for m in re.finditer(r'^resource "(\w+)" "(\w+)" \{(.*?)^\}', text, re.M | re.S):
            if "prevent_destroy = true" in m[3]:
                protected.add(f"{m[1]}.{m[2]}")
    kept = set(deploy.KEPT_IN_PLACE)
    assert "databricks_sql_table.harbor_task_quarantine" in kept
    assert protected and protected <= kept and kept - protected == {"databricks_group_member.ci_admin", "databricks_grant.catalog_ci",
                                                                    "databricks_access_control_rule_set.eval", "databricks_grant.catalog_users"}
    every = "".join(tf.read_text() for tf in (REPO / "infra/terraform/workspace").glob("*.tf"))
    for address in kept - {deploy.CATALOG_USERS}:
        kind, name = address.split(".")
        assert f'resource "{kind}" "{name}"' in every
    # catalog_users is kept only for states from before PR-2a-6: the config forgets it, and must never destroy it.
    assert 'resource "databricks_grant" "catalog_users"' not in every
    assert re.search(r"^removed \{\n  from = databricks_grant\.catalog_users\n  lifecycle \{\n    destroy = false\n  \}\n\}", every, re.M)


def test_the_unbound_key_is_cores_only_prevent_destroy_resource(kit):
    text = (REPO / "bundles/core/resources/tfstate.yml").read_text()
    assert re.search(r"^  postgres_projects:\n    cap_tfstate_project:$", text, re.M) and "prevent_destroy: true" in text
    others = [f for f in (REPO / "bundles").glob("*/resources/*.yml") if "prevent_destroy" in f.read_text() and f.name != "tfstate.yml"]
    assert kit["deploy"].UNBIND_BEFORE_DESTROY == {"core": ["postgres_projects.cap_tfstate_project"]} and others == []


def test_a_dry_run_lists_what_each_stage_would_delete_and_deletes_nothing(kit, tools, tmp_path, capsys):
    ws = Workspace({RECORD_AT: prod_record(kit)}, folders=[f"{KIT_FOLDER}/.bundle/cap-core/prod"])
    rc, runner, client = removal(kit, tools, tmp_path, "--dry-run", client=Client(workspace=ws))

    assert rc == 0 and runner.destroyed == [] and runner.unbound == []
    tf = [c["cmd"][1:3] for c in tf_calls(runner)]
    assert tf == [["init", "-input=false"], ["state", "list"]]  # no state rm, no destroy plan, no apply
    assert client.postgres.deletes == [] and RECORD_AT in ws.files and not [c for c in ws.calls if c[0] == "delete"]
    out = capsys.readouterr().out
    steps = [json.loads(line) for line in out.splitlines() if line.startswith("{")]
    would = {s["step"]: s for s in steps if s["step"].endswith("_would_delete")}
    assert list(would) == ["evals_would_delete", "telemetry_would_delete", "admin_would_delete", "core_would_delete"]
    assert would["core_would_delete"]["keys"] == sorted(UNCHANGED) and would["core_would_delete"]["unbind_then_delete_last"] == \
        ["resources.postgres_projects.cap_tfstate_project"] and would["core_would_delete"]["root_exists"] is True
    tfw = next(s for s in steps if s["step"] == "terraform_would")
    assert tfw["state_rm"] == KEPT_HERE
    assert tfw["destroy"] == ["databricks_entitlements.eval", "databricks_grant.gateway_eval"]
    assert next(s for s in steps if s["step"] == "state_project")["exists"] is True
    read = [s for s in steps if s["step"] == "install_record"]  # the record read before any stage, then what the dry run would delete
    assert read[0]["found"] is True and "would_delete" not in read[0]
    assert read[-1]["exists"] is True and steps[-1]["dry_run"] is True


def test_remove_modes_sdk_calls_and_the_operation_it_waits_on_are_the_sdks():
    """The fakes answer whatever they're given, so a wrong name passes every test above (`.result()` did once): the Lakebase delete
    returns an operation with wait(), and get_project exists."""
    from databricks.sdk.service.postgres import PostgresAPI

    op = inspect.signature(PostgresAPI.delete_project, eval_str=True).return_annotation
    assert callable(getattr(op, "wait", None)) and "purge" in inspect.signature(PostgresAPI.delete_project).parameters
    assert callable(getattr(PostgresAPI, "get_project", None))
    text = (REPO / "ops/cap_kit_ops/deploy.py").read_text()
    assert ".delete_project(TFSTATE_PROJECT, purge=True).wait()" in text and ".result()" not in text


def test_a_bundle_with_no_deployment_is_done_only_if_its_root_is_gone(kit, tools, tmp_path, capsys):
    class NoDeployment(Runner):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[:3] == ["databricks", "bundle", "destroy"] and Path(cwd).name == "evals":
                self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
                return 0, "", "No active deployment found to destroy!\n"
            return super().__call__(cmd, env, cwd, stdin)

    runner = NoDeployment(remove_values(kit["commit"]), state=IN_STATE, shows=[DESTROY], tf_plans=[2], plans={"core": [bundle_plan_json(CORE_INSTALLED)]})
    # part 1, a re-run: evals was removed, its root gone, so it's skipped before validate and its destroy never runs
    rc, runner, _ = removal(kit, tools, tmp_path, runner=runner, roots=REMOVE_ROOTS[1:])
    out = capsys.readouterr().out
    assert rc == 0 and '"skipped": "no bundle root: never deployed, or removed already"' in out
    assert not [c for c in runner.calls if c["cwd"].name == "evals" and c["cmd"][:2] == ["databricks", "bundle"]]  # not even validate

    runner = NoDeployment(remove_values(kit["commit"]), state=IN_STATE, shows=[DESTROY], tf_plans=[2], plans={"core": [bundle_plan_json(CORE_INSTALLED)]})
    ws = Workspace({RECORD_AT: prod_record(kit)}, folders=[f"{KIT_FOLDER}/.bundle/cap-evals/prod"])
    (tmp_path / "2").mkdir()
    rc, runner, _ = removal(kit, tools, tmp_path / "2", runner=runner, client=Client(workspace=ws))
    assert rc == 1 and "its state isn't where this run looked" in capsys.readouterr().out and runner.destroyed == []


def test_a_destroy_with_no_summary_fails_the_stage(kit, tools, tmp_path, capsys):
    class Quiet(Runner):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[:3] == ["databricks", "bundle", "destroy"]:
                self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
                return 0, "", "something else\n"
            return super().__call__(cmd, env, cwd, stdin)

    rc, _, _ = removal(kit, tools, tmp_path, runner=Quiet(remove_values(kit["commit"]), state=IN_STATE, shows=[DESTROY], tf_plans=[2], plans={"core": [bundle_plan_json(CORE_INSTALLED)]}))
    assert rc == 1 and "the destroy printed no summary" in capsys.readouterr().out


def test_an_unbound_project_isnt_unbound_again(kit, tools, tmp_path, capsys):
    runner = remover(kit, state=IN_STATE, shows=[DESTROY], tf_plans=[2],
                     plans={"core": [bundle_plan_json({"resources.schemas.cap_gateway": "skip"})]})  # the project's key isn't in state
    rc, runner, _ = removal(kit, tools, tmp_path, runner=runner)
    assert rc == 0 and runner.unbound == [] and '"skipped": "not in state"' in capsys.readouterr().out


def test_remove_never_runs_for_the_dev_environment_whatever_its_target(kit, tools, tmp_path):
    runner = Runner(remove_values(kit["commit"]))  # target kit, and deploy_run's --env dev
    with pytest.raises(SystemExit, match="never runs on the kit's own dev environment"):
        deploy_run(kit, tools, "--mode", "remove", "--discard-history", runner=runner, work_root=tmp_path)


def test_every_instance_of_a_kept_resource_is_kept_and_nothing_else(kit):
    kept = kit["deploy"].kept
    assert kept('databricks_grant.catalog_users["someone"]') == "databricks_grant.catalog_users"
    assert kept("databricks_grant.catalog_users") == "databricks_grant.catalog_users"
    assert kept('databricks_grant.catalog_users_extra["x"]') is None and kept("databricks_grant.catalog_ci2") is None
    assert kept("databricks_grant.gateway_users[\"x\"]") is None



def test_a_new_environments_state_lists_as_empty_and_the_published_config_is_imported(kit, tools, tmp_path, capsys):
    """A new state has no state file, and `terraform state list` exits 1 saying so: that's an empty state, not an error (seen in
    #190's fresh install on the scratch workspace, where the published config made the stage list the state)."""
    rc, runner, _ = tf_bootstrap(kit, tools, tmp_path, configs=[PUBLISHED], state=None,
                                 shows=[tf_show(restful_resource__coding_agent_config="noop")], tf_plans=[0, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)][:4] == ["init", "state", "import", "plan"]
    assert '"step": "terraform_import"' in capsys.readouterr().out


def test_any_other_state_list_failure_still_stops_the_stage(kit, tools, tmp_path, capsys):
    class Broken(Runner):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[0] == "terraform" and cmd[1:3] == ["state", "list"]:
                self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
                return 1, "", "Error: Failed to load state: connection refused\n"
            return super().__call__(cmd, env, cwd, stdin)

    r = Broken(admin_values(kit["commit"]), configs=[PUBLISHED], plans={"core": [bundle_plan_json(CREATED)],
                                                                         "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]})
    rc, runner, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin,terraform", runner=r, work_root=tmp_path)
    assert rc == 1 and '"step": "terraform_state_list", "t"' in capsys.readouterr().out and "plan" not in [c["cmd"][1] for c in tf_calls(runner)]


def test_a_removal_stops_on_a_missing_terraform_state(kit, tools, tmp_path, capsys):
    """A removal can't tell a missing state from one with nothing in it, so it stops rather than report the stage done while its
    objects stay."""
    rc, runner, client = removal(kit, tools, tmp_path, runner=remover(kit, state=None, shows=[DESTROY], tf_plans=[2]))
    out = capsys.readouterr().out
    assert rc == 1 and '"step": "terraform_state_list", "t"' in out and "No state file was found!" in out
    assert "there's no install record that says Terraform never applied" in out
    assert runner.destroyed == ["evals", "telemetry"] and client.postgres.deletes == [] and RECORD_AT in client.workspace.files


# PR-2a-5: a partial install is removed, and remove mode removes only the install its record names.

NEVER_APPLIED = {"terraform_apply_started_at": None}
APPLIED = {"terraform_apply_started_at": "2026-11-24T08:00:00Z"}


def test_a_partial_install_is_removed_without_touching_what_it_never_made(kit, tools, tmp_path, capsys):
    """core and admin deployed, Terraform never applied (no state), telemetry and evals never deployed (no roots)."""
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, **NEVER_APPLIED)}))
    rc, runner, client = removal(kit, tools, tmp_path, runner=remover(kit, state=None), client=client, roots=REMOVE_ROOTS[2:])

    out = capsys.readouterr().out
    assert rc == 0 and runner.destroyed == ["admin", "core"]
    for bundle in ("evals", "telemetry"):  # skipped before validate, which would have made their roots
        assert not [c for c in runner.calls if c["cwd"].name == bundle and c["cmd"][:2] == ["databricks", "bundle"]]
    assert '"step": "terraform_never_applied"' in out and "no state was ever written" in out
    assert [c["cmd"][1:3] for c in tf_calls(runner)] == [["init", "-input=false"], ["state", "list"]]  # no state rm, no destroy plan
    assert client.postgres.deletes == [("projects/cap-tfstate", True)] and RECORD_AT not in client.workspace.files
    assert '"terraform": "never applied"' in out


def test_a_missing_state_after_an_apply_started_stops_the_removal(kit, tools, tmp_path, capsys):
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, **APPLIED)}))
    rc, runner, client = removal(kit, tools, tmp_path, runner=remover(kit, state=None), client=client)

    out = capsys.readouterr().out
    assert rc == 1 and "an apply started at 2026-11-24T08:00:00Z" in out and "bootstrap this release through Terraform, then remove" in out
    assert runner.destroyed == ["evals", "telemetry"] and client.postgres.deletes == [] and RECORD_AT in client.workspace.files


def test_no_state_project_is_a_state_never_written_when_terraform_never_applied(kit, tools, tmp_path, capsys):
    """core stopped before it made cap-tfstate: with the record saying Terraform never applied, nothing asks Lakebase for it."""
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, **NEVER_APPLIED)}))
    client.postgres = Postgres(projects=())
    rc, runner, client = removal(kit, tools, tmp_path, runner=remover(kit, state=None), client=client, roots=REMOVE_ROOTS[3:])

    out = capsys.readouterr().out
    assert rc == 0 and "no state project (core never made it)" in out and runner.destroyed == ["core"]
    assert not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "postgres"]] and tf_calls(runner) == []
    assert '"skipped": "already gone"' in out and RECORD_AT not in client.workspace.files

    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit)}))  # a record from before the field: the skip isn't taken
    client.postgres = Postgres(projects=())
    (tmp_path / "2").mkdir()
    rc, runner, client = removal(kit, tools, tmp_path / "2", runner=remover(kit, state=None), client=client, roots=REMOVE_ROOTS[3:])
    out = capsys.readouterr().out
    assert rc == 1 and "no state project" not in out and [c for c in runner.calls if c["cmd"][:3] == ["databricks", "postgres", "get-endpoint"]]
    assert runner.destroyed == [] and RECORD_AT in client.workspace.files


def test_a_partial_install_dry_run_says_what_it_would_skip_and_makes_no_root(kit, tools, tmp_path, capsys):
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, **NEVER_APPLIED)}))
    rc, runner, client = removal(kit, tools, tmp_path, "--dry-run", runner=remover(kit, state=None), client=client, roots=REMOVE_ROOTS[2:])

    out = capsys.readouterr().out
    steps = [json.loads(line) for line in out.splitlines() if line.startswith("{")]
    would = {s["step"]: s for s in steps if s["step"].endswith("_would_delete")}
    assert rc == 0 and runner.destroyed == [] and client.postgres.deletes == [] and RECORD_AT in client.workspace.files
    assert would["evals_would_delete"]["root_exists"] is False and would["evals_would_delete"]["keys"] == []
    assert would["admin_would_delete"]["root_exists"] is True
    assert next(s for s in steps if s["step"] == "terraform_never_applied")["dry_run"] is True
    assert not [c for c in runner.calls if c["cwd"].name in ("evals", "telemetry") and c["cmd"][:2] == ["databricks", "bundle"]]


@pytest.mark.parametrize("over, message", [
    ({"release": OTHER_RELEASE}, f"environment prod's install is release {OTHER_RELEASE}"),
    ({"environment": "dev"}, "records environment dev's install, and this run is --env prod"),
])
@pytest.mark.parametrize("dry", [[], ["--dry-run"]])
def test_a_removal_is_refused_for_an_install_its_record_says_isnt_this_one(kit, tools, tmp_path, over, message, dry):
    before = record(kit, **{"environment": "prod", **over})
    client = Client(workspace=Workspace({RECORD_AT: before}))
    runner = remover(kit, state=IN_STATE)
    with pytest.raises(SystemExit) as refused:
        removal(kit, tools, tmp_path, *dry, runner=runner, client=client)

    assert message in str(refused.value) and "delete" not in str(refused.value).lower()  # no advice to delete the record
    assert stage_commands(runner) == [] and client.workspace.files[RECORD_AT] == before and client.postgres.deletes == []


def test_a_new_record_says_terraform_never_applied_until_it_does(kit, tools, tmp_path):
    ws = Workspace()
    rc, _, _ = boot(kit, tools, tmp_path, ws)  # every stage, Terraform with nothing to create: no apply
    final = json.loads(ws.files[RECORD_AT])
    assert rc == 0 and final["status"] == "finished" and final["terraform_apply_started_at"] is None


def test_the_record_says_an_apply_started_just_before_the_first_apply_and_once(kit, tools, tmp_path):
    ws = Workspace()
    runner = Runner(admin_values(kit["commit"]), plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]},
                    shows=[FIRST, FIRST], tf_plans=[2, 2, 0], applies=[1, 0])  # the first apply fails, the retry applies
    ws.seen = lambda: len(runner.calls)
    rc, runner, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin,terraform", runner=runner,
                               client=Client(workspace=ws), work_root=tmp_path)
    assert rc == 0
    marked = [w for w in ws.writes if w[1]]  # overwrites: the marker, then the table's pin (the record isn't finished: not every stage ran)
    assert len(marked) == 2 and json.loads(ws.files[RECORD_AT])["terraform_apply_started_at"]
    applies = [i for i, c in enumerate(runner.calls) if c["cmd"][:2] == ["terraform", "apply"]]
    assert marked[0][2] <= applies[0]  # written before the first apply's command


def test_a_refused_terraform_plan_leaves_the_record_saying_never_applied(kit, tools, tmp_path):
    ws = Workspace()
    with pytest.raises(SystemExit, match="a bootstrap's plan only creates"):
        tf_bootstrap(kit, tools, tmp_path, client=Client(workspace=ws), shows=[tf_show(databricks_grant__a="update")], tf_plans=[2])
    assert json.loads(ws.files[RECORD_AT])["terraform_apply_started_at"] is None


def test_a_record_from_before_the_marker_gains_it_at_its_first_apply(kit, tools, tmp_path):
    ws = Workspace({RECORD_AT: record(kit)})  # started, this release, no marker
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=Client(workspace=ws), shows=[FIRST], tf_plans=[2, 0])
    assert rc == 0 and json.loads(ws.files[RECORD_AT])["terraform_apply_started_at"]


@pytest.mark.parametrize("value", [1, ["t"], ""])
def test_a_marker_that_isnt_a_time_or_null_is_refused(kit, tools, tmp_path, value):
    ws = Workspace({RECORD_AT: record(kit, terraform_apply_started_at=value)})
    with pytest.raises(SystemExit, match="terraform_apply_started_at isn't a time or null"):
        boot(kit, tools, tmp_path, ws)


def test_a_marker_already_set_is_never_moved(kit, tools, tmp_path):
    ws = Workspace({RECORD_AT: record(kit, **APPLIED)})  # a re-run after an earlier run's apply
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=Client(workspace=ws), shows=[FIRST], tf_plans=[2, 0])
    assert rc == 0 and json.loads(ws.files[RECORD_AT])["terraform_apply_started_at"] == APPLIED["terraform_apply_started_at"]


def test_a_record_that_changed_before_the_first_apply_stops_it(kit, tools, tmp_path, capsys):
    ws = Swapped()  # another run's release replaces the record after this run wrote it
    ws.later = record(kit, release=OTHER_RELEASE)
    runner = Runner(admin_values(kit["commit"]), plans={"core": [bundle_plan_json(CREATED)], "admin": [bundle_plan_json({k: "skip" for k in ADMIN})]},
                    shows=[FIRST], tf_plans=[2, 0])
    ws.seen = lambda: len(runner.calls)
    rc, runner, _ = deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core,admin,terraform", runner=runner,
                               client=Client(workspace=ws), work_root=tmp_path)
    assert rc == 1 and "it no longer names this run's release" in capsys.readouterr().out
    assert not [c for c in runner.calls if c["cmd"][:2] == ["terraform", "apply"]] and ws.files[RECORD_AT] == ws.later


def test_a_state_that_exists_is_destroyed_whatever_the_record_says(kit, tools, tmp_path):
    """The skip's safety: a record saying null with a state there (the config import wrote it, say) still gets the state destroyed."""
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, **NEVER_APPLIED)}))
    rc, runner, client = removal(kit, tools, tmp_path, client=client)
    tf = [c["cmd"] for c in tf_calls(runner)]
    assert rc == 0 and [c[-1] for c in tf if c[1:3] == ["state", "rm"]] == KEPT_HERE
    assert [c for c in tf if c[1] == "plan" and "-destroy" in c] and [c[1] for c in tf].count("apply") == 1


def test_a_record_marked_since_it_was_read_stops_the_skip(kit, tools, tmp_path, capsys):
    """A bootstrap that marked the record after main read it (an apply going): the re-read before the skip sees it."""
    ws = Swapped({RECORD_AT: prod_record(kit, **NEVER_APPLIED)})
    ws.later = prod_record(kit, **APPLIED)
    runner = remover(kit, state=None)
    ws.seen = lambda: len(runner.calls)
    rc, runner, client = removal(kit, tools, tmp_path, runner=runner, client=Client(workspace=ws))
    out = capsys.readouterr().out
    assert rc == 1 and "an apply started at 2026-11-24T08:00:00Z" in out and '"step": "terraform_never_applied"' not in out
    assert runner.destroyed == ["evals", "telemetry"] and client.postgres.deletes == []


def test_a_record_marked_since_it_was_read_stops_the_skip_with_no_state_project(kit, tools, tmp_path, capsys):
    """The same where core never made cap-tfstate: the no-project skip re-reads the record too, so the run goes on to get-endpoint."""
    ws = Swapped({RECORD_AT: prod_record(kit, **NEVER_APPLIED)})
    ws.later = prod_record(kit, **APPLIED)
    runner = remover(kit, state=None)
    ws.seen = lambda: len(runner.calls)
    client = Client(workspace=ws)
    client.postgres = Postgres(projects=())
    rc, runner, client = removal(kit, tools, tmp_path, runner=runner, client=client)
    out = capsys.readouterr().out
    assert rc == 1 and '"step": "terraform_never_applied"' not in out
    assert [c for c in runner.calls if c["cmd"][:3] == ["databricks", "postgres", "get-endpoint"]]
    assert runner.destroyed == ["evals", "telemetry"] and client.postgres.deletes == []


@pytest.mark.parametrize("projects", [None, ()], ids=["no state", "no state project"])
@pytest.mark.parametrize("later", [{"release": OTHER_RELEASE}, {"environment": "staging"}], ids=["release", "environment"])
def test_a_record_re_pointed_during_the_removal_gives_no_skip(kit, tools, tmp_path, capsys, projects, later):
    """By the time of the skip the record names another release or environment (re-pointed meanwhile): it can't say this install
    never applied, so nothing is skipped on its word."""
    ws = Swapped({RECORD_AT: prod_record(kit, **NEVER_APPLIED)})
    ws.later = record(kit, **{"environment": "prod", **later, **NEVER_APPLIED})
    runner = remover(kit, state=None)
    ws.seen = lambda: len(runner.calls)
    client = Client(workspace=ws)
    if projects is not None:
        client.postgres = Postgres(projects=projects)
    rc, runner, client = removal(kit, tools, tmp_path, runner=runner, client=client)
    out = capsys.readouterr().out
    assert rc == 1 and "the record changed during this run" in out and '"step": "terraform_never_applied"' not in out
    assert runner.destroyed == ["evals", "telemetry"] and client.postgres.deletes == []


def test_a_state_project_that_cant_be_read_stops_with_its_class_only(kit, tools, tmp_path):
    from databricks.sdk.errors import PermissionDenied

    class Refusing(Postgres):
        def get_project(self, name):
            raise PermissionDenied("a response body that is never printed")

    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, **NEVER_APPLIED)}))
    client.postgres = Refusing()
    with pytest.raises(SystemExit) as refused:
        removal(kit, tools, tmp_path, runner=remover(kit, state=None), client=client)
    assert "can't be read (PermissionDenied)" in str(refused.value) and "response body" not in str(refused.value)


@pytest.mark.parametrize("bundle", ["core", "admin", "telemetry", "evals"])
def test_each_bundles_kit_root_is_the_one_remove_mode_checks(kit, bundle):
    """bundle_root decides whether a removal skips a bundle as never deployed, so every bundle's kit target must root there."""
    text = (REPO / f"bundles/{bundle}/databricks.yml").read_text()
    assert "root_path: ${var.kit_folder}/.bundle/${bundle.name}/${var.environment}" in text[text.index("\n  kit:\n"):]
    root = kit["deploy"].bundle_root(REPO, bundle, {"kit_folder": "/Workspace/Users/ci", "environment": "prod"})
    assert root == f"/Workspace/Users/ci/.bundle/cap-{bundle}/prod"


# PR-2a-6: USE_CATALOG on the adopter's catalog, added by cap-deploy where it's missing, never by Terraform.

def catalog_steps(out: str) -> list[dict]:
    return [json.loads(line) for line in out.splitlines() if line.startswith('{"step": "catalog_access"')]


def lacking(developers=frozenset()):
    """A client whose catalog has the admin holding USE_CATALOG and MANAGE directly, and the developers group whatever it's given."""
    client = Client()
    client.api_client = Permissions(held={"admin@example.invalid": {"USE_CATALOG", "MANAGE"}, "developers": set(developers)})
    return client


def test_a_bootstrap_adds_use_catalog_only_where_its_missing_after_the_final_plan(kit, tools, tmp_path, capsys):
    rc, runner, client = tf_bootstrap(kit, tools, tmp_path, client=lacking(), shows=[FIRST], tf_plans=[2, 0])

    assert rc == 0
    assert client.api_client.patches() == [{"changes": [{"principal": "developers", "add": ["USE_CATALOG"]}]}]  # add-only, one PATCH
    assert all(path.endswith("/catalog/c") for _, path, _, _ in client.api_client.calls)  # bundles/core's catalog
    assert client.api_client.held["admin@example.invalid"] == {"USE_CATALOG", "MANAGE"}  # nothing the admin held is touched
    out = capsys.readouterr().out
    assert out.index('"step": "terraform_final_plan"') < out.index('"step": "catalog_access"')
    assert [{k: s.get(k) for k in ("ok", "granted", "already")} for s in catalog_steps(out)] == [
        {"ok": True, "granted": ["developers"], "already": ["admin@example.invalid"]}]


def test_use_catalog_held_directly_through_all_privileges_or_a_group_is_already_there(kit, tools, tmp_path, capsys):
    rc, _, client = tf_bootstrap(kit, tools, tmp_path, shows=[FIRST], tf_plans=[2, 0])  # HELD: USE_CATALOG, and ALL_PRIVILEGES
    assert rc == 0 and client.api_client.patches() == []
    assert catalog_steps(capsys.readouterr().out)[0]["already"] == CATALOG_USERS


def test_plan_mode_only_reads_who_would_get_use_catalog(kit, tools, tmp_path, capsys):
    rc, runner, client = deploy_run(kit, tools, client=lacking(), work_root=tmp_path)
    assert rc == 0 and client.api_client.patches() == [] and {c[0] for c in client.api_client.calls} == {"GET"}
    step = catalog_steps(capsys.readouterr().out)[0]
    assert step["would_grant"] == ["developers"] and step["already"] == ["admin@example.invalid"]


@pytest.mark.parametrize("path", ["nothing to create", "a retry"])
def test_every_pass_through_terraform_grants_what_is_missing(kit, tools, tmp_path, path):
    """A grant that failed after a good apply is finished by running the same release again: the step runs on every path."""
    if path == "nothing to create":
        run = dict(shows=[tf_show(data__databricks_group__admins="read")], tf_plans=[0, 0])
    else:
        retry = tf_show(databricks_sql_table__harbor_trials="create", databricks_sql_table__ci_runs="create",
                        databricks_grant__catalog_ci="noop", data__databricks_group__admins="read")
        run = dict(shows=[FIRST, retry], tf_plans=[2, 2, 0], applies=[1, 0])
    rc, _, client = tf_bootstrap(kit, tools, tmp_path, client=lacking(), **run)
    assert rc == 0 and client.api_client.patches() == [{"changes": [{"principal": "developers", "add": ["USE_CATALOG"]}]}]


def test_a_failed_final_plan_grants_nothing(kit, tools, tmp_path):
    rc, _, client = tf_bootstrap(kit, tools, tmp_path, client=lacking(), shows=[FIRST], tf_plans=[2, 2])
    assert rc == 1 and client.api_client.calls == []


def test_a_grant_that_doesnt_read_back_stops_the_run(kit, tools, tmp_path, capsys):
    client = lacking()
    client.api_client.sticky = {"developers"}
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST], tf_plans=[2, 0])
    out = capsys.readouterr().out
    assert rc == 1 and catalog_steps(out)[-1]["still_missing"] == ["developers"] and '"failed": "terraform"' in out


@pytest.mark.parametrize("refused, says", [
    ("developers", "developers's privileges on c can't be read (PermissionDenied)"),
    ("PATCH", "USE_CATALOG on c can't be granted (PermissionDenied)"),
])
def test_a_permissions_error_stops_with_its_class_only(kit, tools, tmp_path, capsys, refused, says):
    from databricks.sdk.errors import PermissionDenied

    client = lacking()
    client.api_client.refuse = {refused: PermissionDenied("a response body that is never printed")}
    rc, _, _ = tf_bootstrap(kit, tools, tmp_path, client=client, shows=[FIRST], tf_plans=[2, 0])
    out = capsys.readouterr().out
    assert rc == 1 and catalog_steps(out)[-1]["reason"] == says and "response body" not in out


def test_an_older_states_catalog_users_grants_are_forgotten_not_destroyed(kit, tools, tmp_path, capsys):
    """A state written before PR-2a-6 holds catalog_users' instances: the removed block plans forgets, the one forget a bootstrap
    allows, and the apply runs for them alone."""
    forgets = {f'databricks_grant__catalog_users["{p}"]': "forget" for p in CATALOG_USERS}
    rc, runner, client = tf_bootstrap(kit, tools, tmp_path, shows=[tf_show(databricks_grant__catalog_ci="noop", **forgets)],
                                      tf_plans=[2, 0])
    assert rc == 0 and [c["cmd"][1] for c in tf_calls(runner)] == ["init", "plan", "show", "apply", "plan"]
    out = capsys.readouterr().out
    step = next(json.loads(line) for line in out.splitlines() if line.startswith('{"step": "terraform_forget"'))
    assert step["forgets"] == sorted(f'databricks_grant.catalog_users["{p}"]' for p in CATALOG_USERS)


@pytest.mark.parametrize("other", ["databricks_grant__catalog_ci", "databricks_grant__catalog_users_extra"])
def test_any_other_forget_is_still_refused(kit, tools, tmp_path, other):
    show = tf_show(**{'databricks_grant__catalog_users["a"]': "forget", other: "forget"})
    with pytest.raises(SystemExit, match="a bootstrap's plan only creates") as refused:
        tf_bootstrap(kit, tools, tmp_path, shows=[show], tf_plans=[2])
    assert other.replace("__", ".") in str(refused.value) and 'catalog_users["a"]' not in str(refused.value)


@pytest.mark.parametrize("planned", [{}, {"catalog_users": {"value": "admin@example.invalid"}}, {"catalog_users": {"value": [""]}},
                                     {"catalog_users": {"value": [1]}}], ids=["missing", "a string", "an empty name", "not text"])
def test_a_plan_without_the_catalog_users_list_is_refused(kit, tools, tmp_path, planned):
    show = {**FIRST, "planned_values": {"outputs": planned}}
    with pytest.raises(SystemExit, match="output catalog_users isn't a list of principals"):
        tf_bootstrap(kit, tools, tmp_path, client=lacking(), shows=[show], tf_plans=[2, 0])


@pytest.mark.parametrize("args", [(), ("--dry-run",)], ids=["removal", "dry run"])
def test_remove_mode_leaves_use_catalog_as_it_is(kit, tools, tmp_path, capsys, args):
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit)}))
    rc, _, client = removal(kit, tools, tmp_path, *args, client=client)
    assert rc == 0 and client.api_client.calls == []
    assert catalog_steps(capsys.readouterr().out)[0]["kept"] is True


# PR-2a-7: bootstrap and remove run only as a RUNNING run of this environment's cap-deploy-<env>.

WRITE_MODES = [("bootstrap", ["--mode", "bootstrap", "--stages", "core"]),
               ("remove", ["--env", "prod", "--mode", "remove", "--discard-history", "--dry-run", "--config", "CFG"])]


# drift-check runs only as a RUNNING run of the Job too (it writes its rows), but isn't owner-only: the command center may start it.
JOB_RUN_MODES = WRITE_MODES + [("drift-check", ["--env", "prod", "--mode", "drift-check", "--config", "CFG"])]


def write_run(kit, tools, tmp_path, args, bend=None, client=None):
    """A write-mode run whose Jobs fake `bend` changes first; returns rc, runner, client and the refusal (or None)."""
    client = client or Client(workspace=Workspace({RECORD_AT: prod_record(kit)} if "remove" in args else {}))
    args = [str(inputs(tmp_path / "cfg")) if x == "CFG" else x for x in args]
    a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *args])
    client.api_client.jobs = Jobs(a)
    if bend:
        bend(client.api_client.jobs, client)
    runner = remover(kit, state=IN_STATE, shows=[DESTROY], tf_plans=[2]) if a.mode == "remove" else installed(kit)
    try:
        rc, runner, client = deploy_run(kit, tools, *args, runner=runner, client=client, work_root=tmp_path)
    except SystemExit as stop:
        return None, runner, client, str(stop)
    return rc, runner, client, None


@pytest.mark.parametrize("mode, args", JOB_RUN_MODES, ids=[m for m, _ in JOB_RUN_MODES])
@pytest.mark.parametrize("bend, says", [
    (lambda j, c: setattr(c, "no_job_run", True), "runs only as a run of the Job cap-deploy-"),
    (lambda j, c: j.runs.__setitem__(RUN, {**j.runs[RUN], "job_id": 99}), f"run {RUN} isn't a run of cap-deploy-"),
    (lambda j, c: j.runs[RUN]["status"].__setitem__("state", "TERMINATED"), "is TERMINATED, not RUNNING"),
    (lambda j, c: j.runs.pop(RUN), "isn't a run of cap-deploy-"),
    (lambda j, c: j.runs[RUN]["job_parameters"][0].__setitem__("value", "plan"), "parameters are"),
    (lambda j, c: j.job["settings"]["tasks"][0]["python_wheel_task"]["parameters"].__setitem__(3, "f" * 64), "spec names"),
    (lambda j, c: j.list.append(dict(j.list[0], job_id=78)), "2 Jobs named cap-deploy-"),
    (lambda j, c: j.list.clear(), "0 Jobs named cap-deploy-"),
    (lambda j, c: j.list[0]["settings"]["tags"].__setitem__("cap_kit", "other"), "0 Jobs named cap-deploy-"),
    (lambda j, c: j.job["settings"].__setitem__("max_concurrent_runs", 2), "allows 2 runs at once"),
    (lambda j, c: j.job["settings"].pop("max_concurrent_runs"), "doesn't say how many runs it allows at once"),
], ids=["no job run", "another job", "not running", "no such run", "other parameters", "another release", "two jobs", "no job",
        "untagged", "two at once", "concurrency unset"])
def test_a_write_mode_outside_its_running_job_run_is_refused_before_anything(kit, tools, tmp_path, mode, args, bend, says):
    rc, runner, _, refused = write_run(kit, tools, tmp_path, args, bend)
    assert refused and says in refused and runner.calls == []


# M7 (spike c): the modes the command center must never reach run only while the Job's direct ACL is one person's IS_OWNER, and never as
# a repair. runs/get names no caller, so the ACL is the check; the notebook takes cap-admin's CAN_MANAGE_RUN away before such a run.

GUARDED = WRITE_MODES + [("approvals-table", ["--env", "prod", "--mode", "approvals-table", "--config", "CFG", "--job-run", str(RUN)])]
APP_SP = {"service_principal_name": "app-sp-application-id", "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]}


def owner(level="IS_OWNER", **who):
    return {**(who or {"user_name": "admin@example.invalid"}), "all_permissions": [{"permission_level": level, "inherited": False}]}


@pytest.mark.parametrize("mode, args", GUARDED, ids=[m for m, _ in GUARDED])
@pytest.mark.parametrize("acl, says", [
    ([owner(), APP_SP], "admin@example.invalid: IS_OWNER, app-sp-application-id: CAN_MANAGE_RUN"),
    ([owner(), {"group_name": "users", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False}]}], "users: CAN_VIEW"),
    ([owner(), owner("CAN_MANAGE", user_name="someone@example.invalid")], "someone@example.invalid: CAN_MANAGE"),
    ([{"user_name": "admin@example.invalid", "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False},
                                                                 {"permission_level": "CAN_MANAGE_RUN", "inherited": False}]}],
     "admin@example.invalid: CAN_MANAGE_RUN, admin@example.invalid: IS_OWNER"),
    ([owner(service_principal_name="cap-ci-application-id")], "cap-ci-application-id: IS_OWNER"),
    ([owner("CAN_MANAGE")], "admin@example.invalid: CAN_MANAGE"),
    ([], "are none"),
], ids=["the app's run rights", "another grant", "another person", "the owner twice", "an SP owner", "no owner", "nothing"])
def test_a_guarded_mode_runs_only_while_one_person_owns_the_job_alone(kit, tools, tmp_path, mode, args, acl, says):
    rc, runner, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: setattr(j, "acl", acl))
    assert refused and says in refused and "the command center" in refused and runner.calls == []


@pytest.mark.parametrize("mode, args", GUARDED, ids=[m for m, _ in GUARDED])
def test_an_unreadable_job_acl_refuses_by_class(kit, tools, tmp_path, mode, args):
    from databricks.sdk.errors import PermissionDenied

    rc, runner, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: setattr(j, "acl", PermissionDenied("a body never printed")))
    assert refused and "can't be read as cap-ci (PermissionDenied)" in refused and "body" not in refused and runner.calls == []


@pytest.mark.parametrize("mode, args", GUARDED, ids=[m for m, _ in GUARDED])
def test_a_guarded_mode_never_runs_as_a_repair(kit, tools, tmp_path, mode, args):
    history = [{"type": "ORIGINAL", "status": {"state": "TERMINATED"}}, {"type": "REPAIR", "id": 37812355664944, "status": {"state": "RUNNING"}}]
    rc, runner, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: j.runs[RUN].__setitem__("repair_history", history))
    assert refused and f"run {RUN} of cap-deploy-" in refused and "is a repair" in refused and runner.calls == []


@pytest.mark.parametrize("mode, args", GUARDED, ids=[m for m, _ in GUARDED])
def test_a_guarded_mode_asks_for_the_runs_history_and_its_acl(kit, tools, tmp_path, mode, args):
    history = [{"type": "ORIGINAL", "status": {"state": "RUNNING"}}]  # a run never repaired lists only itself
    rc, runner, client, refused = write_run(kit, tools, tmp_path, args, lambda j, c: j.runs[RUN].__setitem__("repair_history", history))
    assert refused is None or "is a repair" not in refused and "own permissions" not in refused
    calls = client.api_client.jobs.calls
    assert ("GET", "/api/2.2/jobs/runs/get", {"run_id": RUN, "include_history": "true"}) in calls  # without it, no repair_history
    assert ("GET", f"/api/2.0/permissions/jobs/{JOB}", None) in calls


@pytest.mark.parametrize("mode, args", WRITE_MODES, ids=[m for m, _ in WRITE_MODES])
def test_a_jobs_read_error_is_refused_by_class_naming_admins(kit, tools, tmp_path, mode, args):
    from databricks.sdk.errors import PermissionDenied

    rc, runner, _, refused = write_run(kit, tools, tmp_path, args,
                                       lambda j, c: setattr(j, "refuse", PermissionDenied("a body that is never printed")))
    assert "can't be read as cap-ci (PermissionDenied)" in refused and "member of admins" in refused and "body" not in refused
    assert runner.calls == []


def test_an_unresolved_job_run_or_parameter_fails_closed(kit, tools, tmp_path):
    with pytest.raises(SystemExit, match=re.escape("--job-run '{{job.run_id}}' isn't a run ID")):
        deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core", "--job-run", "{{job.run_id}}", work_root=tmp_path)
    with pytest.raises(SystemExit, match="isn't a run ID"):  # digits, but not ASCII ones: int() would read the same run
        deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core", "--job-run", "\u0664\u0662\u0664\u0662", work_root=tmp_path)
    with pytest.raises(SystemExit) as parse_error:  # argparse: not true or false
        deploy_run(kit, tools, "--mode", "bootstrap", "--dry-run={{job.parameters.dry_run}}", work_root=tmp_path)
    assert parse_error.value.code == 2
    with pytest.raises(SystemExit, match=re.escape("--mode {{job.parameters.mode}}: it's one of plan, bootstrap, remove")):
        deploy_run(kit, tools, "--mode", "{{job.parameters.mode}}", work_root=tmp_path)


@pytest.mark.parametrize("flags, dry, discard", [([], False, False), (["--dry-run"], True, False), (["--dry-run=true"], True, False),
                                                  (["--dry-run=false"], False, False), (["--discard-history"], False, True),
                                                  (["--discard-history=false", "--dry-run", "false"], False, False)])
def test_the_flags_take_true_false_or_nothing(kit, flags, dry, discard):
    a = kit["deploy"].parse(["--release-zip", "z", "--release", "r", "--env", "dev", *flags])
    assert (a.dry_run, a.discard_history) == (dry, discard)


def test_a_bootstrap_run_of_its_job_passes_and_says_so(kit, tools, tmp_path, capsys):
    rc, _, client, refused = write_run(kit, tools, tmp_path, ["--mode", "bootstrap", "--stages", "core"])
    out = capsys.readouterr().out
    step = next(json.loads(line) for line in out.splitlines() if line.startswith('{"step": "job_run"'))
    assert refused is None and rc == 0 and step == {**step, "ok": True, "job": JOB, "run": RUN, "state": "RUNNING", "mode": "bootstrap",
                                                    "dry_run": "false", "discard_history": "false"}
    start = next(json.loads(line) for line in out.splitlines() if line.startswith('{"step": "start"'))
    assert start["job_run"] == str(RUN) and start["dry_run"] is False and start["discard_history"] is False


def test_plan_mode_reads_no_job(kit, tools, tmp_path):
    rc, _, client = deploy_run(kit, tools, "--stages", "core", work_root=tmp_path)
    assert rc == 0 and client.api_client.jobs.calls == []


@pytest.mark.parametrize("state", ["RUNNING", "PENDING", "QUEUED", "BLOCKED"])
def test_a_removal_with_another_run_going_or_queued_is_refused(kit, tools, tmp_path, state):
    args = ["--env", "prod", "--mode", "remove", "--discard-history", "--config", "CFG"]
    rc, runner, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: j.active.__setitem__(
        0, [{"run_id": RUN, "status": {"state": "RUNNING"}}, {"run_id": 5151, "status": {"state": state}}]))
    assert refused and f"run 5151 ({state})" in refused and "won't run with other runs" in refused and runner.calls == []


def test_a_bootstrap_beside_a_queued_run_goes_on(kit, tools, tmp_path):
    rc, _, _, refused = write_run(kit, tools, tmp_path, ["--mode", "bootstrap", "--stages", "core"], lambda j, c: j.active.__setitem__(
        0, [{"run_id": RUN, "status": {"state": "RUNNING"}}, {"run_id": 5151, "status": {"state": "QUEUED"}}]))
    assert refused is None and rc == 0


def test_a_removal_names_a_run_queued_while_it_ran(kit, tools, tmp_path, capsys):
    args = ["--env", "prod", "--mode", "remove", "--discard-history", "--config", "CFG"]
    rc, _, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: j.active.extend(
        [[{"run_id": RUN, "status": {"state": "RUNNING"}}, {"run_id": 6161, "status": {"state": "QUEUED"}}]]))
    out = capsys.readouterr().out
    step = next(json.loads(line) for line in out.splitlines() if line.startswith('{"step": "queued_after"'))
    assert refused is None and rc == 0 and step["runs"] == [6161] and "bootstrap afresh" in step["reason"]


def test_a_removal_doesnt_wait_on_a_drift_check_but_still_waits_on_anything_else(kit, tools, tmp_path):
    args = ["--env", "prod", "--mode", "remove", "--discard-history", "--dry-run", "--config", "CFG"]
    check = [{"name": "mode", "default": "drift-check"}]
    rc, _, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: j.active.__setitem__(
        0, [{"run_id": RUN, "status": {"state": "RUNNING"}}, {"run_id": 6161, "status": {"state": "QUEUED"}, "job_parameters": check}]))
    assert refused is None and rc == 0
    (tmp_path / "2").mkdir()
    rc, _, _, refused = write_run(kit, tools, tmp_path / "2", args, lambda j, c: j.active.__setitem__(
        0, [{"run_id": RUN, "status": {"state": "RUNNING"}}, {"run_id": 6262, "status": {"state": "QUEUED"}}]))
    assert refused and "run 6262 (QUEUED)" in refused


def test_a_drift_check_queued_while_a_removal_ran_isnt_named_as_a_bootstrap(kit, tools, tmp_path, capsys):
    """The Job's default mode is drift-check (its schedule's): a queued one only plans, so the removal doesn't warn it will install."""
    args = ["--env", "prod", "--mode", "remove", "--discard-history", "--config", "CFG"]
    check = [{"name": "mode", "default": "drift-check"}]
    rc, _, _, refused = write_run(kit, tools, tmp_path, args, lambda j, c: j.active.extend(
        [[{"run_id": RUN, "status": {"state": "RUNNING"}}, {"run_id": 6161, "status": {"state": "QUEUED"}, "job_parameters": check},
          {"run_id": 6262, "status": {"state": "QUEUED"}}]]))  # 6262's parameters aren't listed: runs/get has none, so it's named
    out = capsys.readouterr().out
    step = next(json.loads(line) for line in out.splitlines() if line.startswith('{"step": "queued_after"'))
    assert refused is None and rc == 0 and step["runs"] == [6262]


def test_a_failed_read_after_a_removal_is_reported_and_the_removal_stands(kit, tools, tmp_path, capsys):
    args = ["--env", "prod", "--mode", "remove", "--discard-history", "--config", "CFG"]

    def later(j, c):
        real = j.do
        def do(method, path, query=None, body=None):
            if path == "/api/2.2/jobs/runs/list" and sum(1 for x in j.calls if x[1] == path) >= 1:
                raise ValueError("a response that isn't JSON")
            return real(method, path, query, body)
        j.do = do
    rc, _, _, refused = write_run(kit, tools, tmp_path, args, later)
    out = capsys.readouterr().out
    step = next(json.loads(line) for line in out.splitlines() if line.startswith('{"step": "queued_after"'))
    assert refused is None and rc == 0 and step["ok"] is False and "(ValueError)" in step["reason"] and "isn't JSON" not in out


# ---- II-7: the run's rows in cap_obs.ci_runs, for the command center's Latest deploys card ----

STAGE_NAMES = ["core", "admin", "terraform", "telemetry", "evals"]
CI_CORE = {"resources.schemas.s": "create", "resources.jobs.j": "create", "resources.volumes.v": "skip"}
CI_TELEMETRY = {"resources.dashboards.t0": "create", "resources.alerts.freshness": "create"}
CI_EVALS = {"resources.jobs.cap_harbor_regression": "create", "resources.dashboards.evals": "create", "resources.jobs.x": "create"}


def skipped(plan):
    return bundle_plan_json({k: "skip" for k in plan})


def ci_runner(kit, warehouse="wh1", telemetry=None, **kw):
    """A bootstrap of every stage with something to create in each (2 in core, 2 in admin, Terraform's 3, 2 in telemetry, 3 in evals),
    and a kit warehouse in the values: the rows need one. `telemetry` replaces telemetry's plans."""
    v = admin_values(kit["commit"])
    if warehouse:
        v["warehouse"] = warehouse
    plans = {"core": [bundle_plan_json(CI_CORE), skipped(CI_CORE)], "admin": [bundle_plan_json(ADMIN), skipped(ADMIN)],
             "telemetry": telemetry or [bundle_plan_json(CI_TELEMETRY), skipped(CI_TELEMETRY)],
             "evals": [bundle_plan_json(CI_EVALS), skipped(CI_EVALS)]}
    kw = {"shows": [FIRST], "tf_plans": [2, 0], **kw}
    return Runner(v, plans=plans, **kw)


def ci_rows(client) -> list[tuple]:
    """The rows the run's one statement wrote: (stage, conclusion, add, change, delete), in order."""
    if not client.api_client.statements:
        return []
    [body] = client.api_client.statements
    p = {x["name"]: x["value"] for x in body["parameters"]}
    return [(p[f"job{n}"], p[f"con{n}"], p[f"add{n}"], p[f"change{n}"], p[f"del{n}"]) for n in range(sum(k.startswith("job") for k in p))]


def ci_shared(client) -> dict:
    [body] = client.api_client.statements
    return {x["name"]: x["value"] for x in body["parameters"] if x["name"] in ("tbl", "run", "ref", "sha", "url", "wf", "ev")}


def test_a_bootstrap_writes_one_row_per_stage_in_one_statement_with_each_stages_plan_counts(kit, tools, tmp_path, capsys):
    rc, _, client = deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit), work_root=tmp_path)

    assert rc == 0
    assert ci_rows(client) == [("core", "success", "2", "0", "0"), ("admin", "success", "2", "0", "0"), ("terraform", "success", "3", "0", "0"),
                               ("telemetry", "success", "2", "0", "0"), ("evals", "success", "3", "0", "0")]
    assert ci_shared(client) == {"tbl": "`c`.cap_obs.ci_runs", "run": str(RUN), "ref": f"release {kit['anchor'][:12]}", "sha": kit["commit"],
                                 "url": f"{HOST}/jobs/{JOB}/runs/{RUN}", "wf": "cap-deploy", "ev": "workflow_dispatch"}
    [body] = client.api_client.statements
    assert body["warehouse_id"] == "wh1" and {x["type"] for x in body["parameters"]} == {"STRING"}
    assert "change_id" not in body["statement"] and "cid" not in {x["name"] for x in body["parameters"]}  # a bootstrap applies no change
    assert body["statement"].startswith(
        "INSERT INTO IDENTIFIER(:tbl) (recorded_at, workflow, job, run_id, run_attempt, event, ref, commit_sha, conclusion, plan_add, "
        "plan_change, plan_delete, url) SELECT current_timestamp(), :wf, :job0, :run, 1, :ev, :ref, :sha, :con0, ")
    assert body["statement"].count("UNION ALL") == 4 and len(client.api_client.statements) == 1
    [said] = steps(capsys.readouterr().out, "ci_run")
    assert said["ok"] is True and said["written"] is True and said["rows"] == 5 and said["stages"] == STAGE_NAMES


def test_the_rows_columns_are_terraforms_with_change_id_last_and_cis_writer_names_the_rest(kit):
    """cap-deploy's INSERT and .github/actions/record-ci-run's name the same 13 columns, and Terraform's table has them in that order with
    change_id last: the provider adds a last column in place, and the CI writer, naming its columns, leaves change_id null."""
    tf = (REPO / "infra/terraform/workspace/command_center.tf").read_text()
    block = tf.split('resource "databricks_sql_table" "ci_runs"', 1)[1].split("\nresource ", 1)[0]
    columns = re.findall(r'column \{\s*name\s*=\s*"([a-z_]+)"', block)
    ours = [c.strip() for c in kit["deploy"].CI_RUNS_COLUMNS.split(",")]
    assert columns == ours + ["change_id"]
    action = (REPO / ".github/actions/record-ci-run/action.yml").read_text()
    assert f"INSERT INTO IDENTIFIER(:tbl) ({kit['deploy'].CI_RUNS_COLUMNS}) SELECT" in action and "change_id" not in action


@pytest.mark.parametrize("counts, numbers", [
    ({"create": 2, "skip": 5}, (2, 0, 0)),
    ({"update": 1, "update_id": 1, "resize": 1}, (0, 3, 0)),
    ({"delete": 2}, (0, 0, 2)),
    ({"recreate": 1}, (1, 0, 1)),  # a bundle's recreate and Terraform's replace are each an add and a delete
    ({"replace": 2, "read": 4}, (2, 0, 2)),
    ({"forget": 1, "forget_and_create": 1}, (1, 2, 0)),  # a forget is a change (the drift check counts it); a read is nothing
    ({}, (0, 0, 0)),
])
def test_plan_actions_are_counted_as_terraforms_summary_counts_them(kit, counts, numbers):
    assert kit["deploy"].plan_numbers(counts) == dict(zip(("add", "change", "delete"), numbers))


def test_a_stage_that_refuses_is_a_failure_row_and_the_stages_after_it_have_none(kit, tools, tmp_path):
    runner = ci_runner(kit, telemetry=[bundle_plan_json({"resources.dashboards.t0": "update"})])  # a bootstrap only creates: a refusal
    client = Client()
    with pytest.raises(SystemExit):
        deploy_run(kit, tools, "--mode", "bootstrap", runner=runner, client=client, work_root=tmp_path)

    assert ci_rows(client) == [("core", "success", "2", "0", "0"), ("admin", "success", "2", "0", "0"), ("terraform", "success", "3", "0", "0"),
                               ("telemetry", "failure", "0", "1", "0")]  # its plan's one update, read before the refusal; evals never started


def test_a_stage_that_fails_is_a_failure_row_with_the_counts_its_plan_showed(kit, tools, tmp_path):
    again = bundle_plan_json(CI_TELEMETRY)  # the re-plan still has creates: the stage fails
    rc, _, client = deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit, telemetry=[again, again]), work_root=tmp_path)

    assert rc == 1
    assert ci_rows(client)[-1] == ("telemetry", "failure", "2", "0", "0") and [r[0] for r in ci_rows(client)] == STAGE_NAMES[:4]


@pytest.mark.parametrize("runner_kw, why", [({"fail": ("core", "validate")}, "core failed, before Terraform's stage"),
                                            ({"tf_plan_rc": 1, "tf_plans": None, "shows": None}, "Terraform's stage failed")])
def test_a_bootstrap_whose_terraform_stage_didnt_end_well_writes_nothing(kit, tools, tmp_path, capsys, runner_kw, why):
    rc, _, client = deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit, **runner_kw), work_root=tmp_path)

    assert rc == 1, why
    assert client.api_client.statements == []  # cap_obs.ci_runs is Terraform's table: there's none to write yet
    [said] = steps(capsys.readouterr().out, "ci_run")
    assert said["ok"] is True and said["written"] is False and "Terraform" in said["reason"]


def test_a_row_holds_the_stage_and_its_conclusion_never_error_text_a_token_or_a_parameter(kit, tools, tmp_path):
    runner = ci_runner(kit, fail=("telemetry", "plan"), stderr="LEAKED-ERROR-TEXT")  # the CLI fails, printing a token and a message
    client = Client()
    rc, _, client = deploy_run(kit, tools, "--mode", "bootstrap", runner=runner, client=client, work_root=tmp_path)

    assert rc == 1 and ci_rows(client)[-1][:2] == ("telemetry", "failure")
    [body] = client.api_client.statements
    sent = json.dumps(body)
    assert "LEAKED-ERROR-TEXT" not in sent and "Bearer" not in sent and "something broke" not in sent
    assert not any(token in sent for token in [*client.minted, *runner.credentials])
    values_ = {x["name"]: x["value"] for x in body["parameters"]}
    allowed = {f"job{n}" for n in range(4)} | {f"con{n}" for n in range(4)} | {f"{k}{n}" for k in ("add", "change", "del") for n in range(4)}
    assert set(values_) == allowed | {"tbl", "run", "ref", "sha", "url", "wf", "ev"}  # nothing else, the Job's parameters included
    assert {v for k, v in values_.items() if k.startswith(("job", "con"))} <= {*STAGE_NAMES, "success", "failure"}
    assert all(re.fullmatch(r"\d*", v) for k, v in values_.items() if k.startswith(("add", "change", "del")))


def test_a_write_that_doesnt_land_is_a_warning_and_the_runs_result_stands(kit, tools, tmp_path, capsys):
    client = Client()
    client.api_client.statement_reply = ValueError("a response body with LEAKED-BODY-TEXT")
    rc, _, _ = deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit), client=client, work_root=tmp_path)

    out = capsys.readouterr().out
    assert rc == 0 and steps(out, "done")[-1]["ok"] is True
    [said] = steps(out, "ci_run")
    assert said["ok"] is True and said["written"] is False and "(ValueError)" in said["warning"]  # ok: the notebook grades ok:false as FIX
    assert "LEAKED-BODY-TEXT" not in out


def test_a_statement_that_ends_failed_names_its_state_only(kit, tools, tmp_path, capsys):
    client = Client()
    client.api_client.statement_reply = {"status": {"state": "FAILED", "error": {"message": "LEAKED-STATEMENT-TEXT"}}}
    rc, _, _ = deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit), client=client, work_root=tmp_path)

    out = capsys.readouterr().out
    [said] = steps(out, "ci_run")
    assert rc == 0 and said["written"] is False and "ended FAILED" in said["warning"] and "LEAKED-STATEMENT-TEXT" not in out
    assert len(client.api_client.statements) == 1  # a bootstrap names no change_id, so there's nothing to send again without it


def test_without_a_kit_warehouse_the_rows_are_skipped_and_the_run_goes_on(kit, tools, tmp_path, capsys):
    rc, _, client = deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit, warehouse=None), work_root=tmp_path)

    assert rc == 0 and client.api_client.statements == []
    [said] = steps(capsys.readouterr().out, "ci_run")
    assert said["ok"] is True and said["written"] is False and "warehouse" in said["warning"]


def test_a_plan_a_removal_and_a_run_that_started_no_stage_write_no_rows(kit, tools, tmp_path):
    assert kit["deploy"].CI_RUN_MODES == ("bootstrap", "apply", "drift-check")  # drift-check: test_deploy_apply.py's drift tests
    v = admin_values(kit["commit"])
    v["warehouse"] = "wh1"
    _, _, client = deploy_run(kit, tools, "--mode", "plan", runner=Runner(v), work_root=tmp_path)
    assert client.api_client.statements == []
    runner = remover(kit, state=IN_STATE, shows=[DESTROY], tf_plans=[2])
    runner.values["warehouse"] = "wh1"
    rc, _, client = removal(kit, tools, tmp_path, runner=runner)
    assert rc == 0 and client.api_client.statements == []
    with pytest.raises(SystemExit):  # refused before any stage: a release that isn't this wheel's
        client = Client()
        deploy_run(kit, tools, "--mode", "bootstrap", runner=ci_runner(kit), client=client, work_root=tmp_path, release="0" * 64)
    assert client.api_client.statements == []


# ---- command_center_group: a workspace group the workspace can see, checked before any stage; CAN_USE in core and admin ----

def cc_run(kit, tools, tmp_path, group, groups=None):
    v = values(kit["commit"])
    if group is not None:
        for b in ("core", "admin"):
            v["vars"][b]["command_center_group"] = group
    client = Client()
    if groups is not None:
        client.api_client.workspace_groups = groups
    return deploy_run(kit, tools, runner=Runner(v), client=client, work_root=tmp_path)


def test_without_command_center_group_nothing_is_read(kit, tools, tmp_path):
    rc, _, client = cc_run(kit, tools, tmp_path, None)
    assert rc == 0 and client.api_client.group_reads == []
    rc, _, client = cc_run(kit, tools, tmp_path, "admins")  # the bundles' default: workspace admins, no check needed
    assert rc == 0 and client.api_client.group_reads == []


def test_a_workspace_group_the_workspace_sees_passes_before_any_stage(kit, tools, tmp_path, capsys):
    rc, runner, client = cc_run(kit, tools, tmp_path, "platform-admins", [{"id": "7", "displayName": "platform-admins"}])
    out = capsys.readouterr().out
    assert rc == 0 and client.api_client.group_reads == [{"filter": 'displayName eq "platform-admins"', "attributes": "id,displayName"}]
    assert out.index('"step": "command_center_group"') < out.index('"step": "core_validate"')


@pytest.mark.parametrize("groups, says", [
    ([], "no workspace group has that name"),
    ([{"id": "7", "displayName": "platform-admins"}, {"id": "8", "displayName": "platform-admins"}], "2 groups have that name"),
    ([{"id": "7", "displayName": "Platform-Admins"}], "no workspace group has that name"),  # SCIM's eq ignores case; kit.yaml's name must be exact
])
def test_a_group_the_workspace_cant_see_or_two_of_them_stop_the_run_before_any_stage(kit, tools, tmp_path, capsys, groups, says):
    v = values(kit["commit"])
    for b in ("core", "admin"):
        v["vars"][b]["command_center_group"] = "platform-admins"
    client = Client()
    client.api_client.workspace_groups = groups
    runner = Runner(v)
    with pytest.raises(SystemExit):
        deploy_run(kit, tools, runner=runner, client=client, work_root=tmp_path)
    assert says in capsys.readouterr().out and not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]]


def test_groups_that_cant_be_read_stop_the_run_by_class(kit, tools, tmp_path, capsys):
    from databricks.sdk.errors import PermissionDenied

    with pytest.raises(SystemExit):
        cc_run(kit, tools, tmp_path, "platform-admins", PermissionDenied("a body with LEAKED-TEXT"))
    out = capsys.readouterr().out
    assert "can't be read as cap-ci (PermissionDenied)" in out and "LEAKED-TEXT" not in out


@pytest.mark.parametrize("name", ['a" or "1', "\\", "   ", ""], ids=["quote", "backslash", "blank", "empty"])
def test_a_name_a_filter_cant_hold_is_refused(kit, tools, tmp_path, capsys, name):
    with pytest.raises(SystemExit):
        cc_run(kit, tools, tmp_path, name, [])
    assert "isn't a group name a filter can hold" in capsys.readouterr().out


def test_any_error_reading_the_groups_is_refused_by_its_class(kit, tools, tmp_path, capsys):
    with pytest.raises(SystemExit):
        cc_run(kit, tools, tmp_path, "platform-admins", ValueError("a response that isn't JSON, LEAKED-TEXT"))
    out = capsys.readouterr().out
    assert "can't be read as cap-ci (ValueError)" in out and "LEAKED-TEXT" not in out


def test_both_bundles_values_are_checked(kit, tools, tmp_path, capsys):
    """bundle-vars gives core and admin the one shared value; the check reads both anyway, so neither can carry a group it didn't see."""
    v = values(kit["commit"])
    v["vars"]["admin"]["command_center_group"] = "nobody-here"  # core keeps the default
    client = Client()
    client.api_client.workspace_groups = []
    with pytest.raises(SystemExit):
        deploy_run(kit, tools, runner=Runner(v), client=client, work_root=tmp_path)
    out = capsys.readouterr().out  # no install yet: the release's own config/dev/kit.yaml, and install again is the way out
    assert "command_center_group 'nobody-here' (from config/dev/kit.yaml): no workspace group has that name" in out
    assert "Recreate or assign that group, or fix it and run install again" in out and "change set" not in out


@pytest.mark.parametrize("started", [False, True], ids=["no record", "an install started and not finished"])
def test_a_bootstrap_checks_the_group_before_any_stage(kit, tools, tmp_path, capsys, started):
    v = boot_values(kit["commit"])
    for b in ("core", "admin"):
        v["vars"][b]["command_center_group"] = "nobody-here"
    client = Client(workspace=Workspace({RECORD_AT: record(kit)})) if started else Client()
    client.api_client.workspace_groups = []
    runner = Runner(v)
    with pytest.raises(SystemExit):
        deploy_run(kit, tools, "--mode", "bootstrap", "--stages", "core", runner=runner, client=client, work_root=tmp_path)
    out = capsys.readouterr().out  # a bootstrap installs: nothing is installed yet that a change set could move
    assert "(from config/dev/kit.yaml): no workspace group has that name" in out and "fix it and run install again" in out
    assert not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]] and client.workspace.writes == []


@pytest.mark.parametrize("new, says", [
    ({"command_center_group": " Users "}, '"users" is every workspace user'),
    ({"command_center_group": " Account Users "}, '"account users" is every user in the account'),  # trimmed, whatever its case
    ({"bundles": {"admin": {"command_center_group": "platform-admins"}}}, "bundles.admin.command_center_group: set it once at kit.yaml's top level"),
    ({"bundles": {"core": {"command_center_group": "platform-admins"}}}, "bundles.core.command_center_group: set it once at kit.yaml's top level"),
])
def test_a_draft_is_refused_early_for_users_or_a_per_bundle_group(kit, new, says):
    import cap_kit_ops.changes as changes

    assert any(says in p for p in changes.check_kit_yaml({}, new))
    assert changes.check_kit_yaml({}, {"command_center_group": "platform-admins"}) == []


def test_core_and_admin_each_give_the_group_exactly_one_can_use_entry_and_default_to_admins():
    """The two permissions entries the key adds, and the default: a direct admins CAN_USE entry, which grants nothing new (admins hold
    CAN_MANAGE on every warehouse and app). bundle-vars passes the key to these two bundles only (its tftest)."""
    import yaml

    warehouse = yaml.safe_load((REPO / "bundles/core/resources/sql_warehouses.yml").read_text())["resources"]["sql_warehouses"]["cap_evals_warehouse"]
    app = yaml.safe_load((REPO / "bundles/admin/resources/app.yml").read_text())["resources"]["apps"]["cap_admin"]
    for perms in (warehouse["permissions"], app["permissions"]):
        assert [p for p in perms if p.get("group_name")] == [{"level": "CAN_USE", "group_name": "${var.command_center_group}"}]
    for bundle in ("core", "admin"):
        declared = yaml.safe_load((REPO / f"bundles/{bundle}/databricks.yml").read_text())["variables"]["command_center_group"]
        assert declared["default"] == "admins"
    for bundle in ("telemetry", "evals"):
        assert "command_center_group" not in yaml.safe_load((REPO / f"bundles/{bundle}/databricks.yml").read_text())["variables"]


def test_command_center_group_is_an_access_key_a_change_can_move(kit):
    """ACCESS_KEYS (red on the card), not IMMUTABLE or BUNDLE_IMMUTABLE (a change set may name another group); a shared key in
    bundle-vars and not a reserved one; and a top-level key kit.tf takes."""
    import cap_kit_ops.changes as changes

    assert "command_center_group" in changes.ACCESS_KEYS
    assert "command_center_group" not in changes.IMMUTABLE and "command_center_group" not in changes.BUNDLE_IMMUTABLE
    module = (REPO / "infra/terraform/workspace/modules/bundle-vars/main.tf").read_text()
    shared = module.split("shared_keys = {", 1)[1].split("}", 1)[0]
    reserved = module.split("reserved = {", 1)[1].split("}", 1)[0]
    assert re.search(r"^\s*command_center_group\s*=", shared, re.M) and "command_center_group" not in reserved
    assert '"command_center_group"' in (REPO / "infra/terraform/workspace/kit.tf").read_text().split("kit_top_optional", 1)[1].split("\n", 1)[0]


# ---------------------------------------------------------------------------
# admin_code wedge pre-check, bounded poll, and before_deployment_id guard
# ---------------------------------------------------------------------------

_ADMIN_VARS = {"kit_folder": "/Workspace/kit", "environment": "prod"}
_ADMIN_EXPECTED = "/Workspace/kit/.bundle/cap-admin/prod/files/app"
_ADMIN_RELEASE = "a" * 64
_ADMIN_CHANGE = "ch-next8-test"
_ADMIN_PLAN_RUN = "987654321"


def _owed_record() -> bytes:
    return json.dumps({
        "environment": "prod",
        "release": _ADMIN_RELEASE,
        "commit": "b" * 40,
        "status": "finished",
        "started_at": "2026-12-01T00:00:00Z",
        "finished_at": "2026-12-01T00:05:00Z",
        "applied_change": _ADMIN_CHANGE,
        "applied_at": "2026-12-11T00:00:00Z",
        "admin_code_at": None,
    }).encode()


def _dep(dep_id: str, state: str = "SUCCEEDED", source: str = _ADMIN_EXPECTED, *,
         update_time: str | None = None, create_time: str | None = None, message: str = "") -> dict:
    out: dict = {"deployment_id": dep_id, "source_code_path": source, "status": {"state": state, "message": message}}
    if update_time is not None:
        out["update_time"] = update_time
    if create_time is not None:
        out["create_time"] = create_time
    return out


class _FakeClock:
    def __init__(self, wall_start: float = 1_797_000_000.0):
        self.wall = wall_start
        self.mono = 0.0
        self.slept: list[float] = []

    def now(self) -> float:
        return self.wall

    def clock(self) -> float:
        return self.mono

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.wall += seconds
        self.mono += seconds


def _admin_code_events(out: str) -> list[dict]:
    return [json.loads(line) for line in out.splitlines() if line.startswith("{")]


def _run_admin_code(kit: dict, client: Client, runner_fn, tmp_path: Path, clk: _FakeClock) -> bool:
    return kit["deploy"].admin_code(
        client, "https://example.invalid", tmp_path, tmp_path, tmp_path, "kit", _ADMIN_VARS,
        runner_fn, RECORD_AT, _ADMIN_RELEASE, _ADMIN_CHANGE, plan_run=_ADMIN_PLAN_RUN,
        now=clk.now, clock=clk.clock, sleep=clk.sleep,
    )


def test_admin_code_precheck_fails_fast_when_pending_stuck_10m(kit, tmp_path, capsys):
    """Pre-check sees pending_deployment IN_PROGRESS >= 10 min without updating: fails fast, skips bundle run, prints exact stop + recovery."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)  # 2026-12-11T12:10:00Z approx; exact delta 600s below
    stuck_ts = deploy.datetime.fromtimestamp(clk.wall - 660, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = {
        "active_deployment": _dep("dep-old"),
        "pending_deployment": _dep("dep-wedged", state="IN_PROGRESS", update_time=stuck_ts, message="Preparing source code"),
    }
    calls = []
    ok = _run_admin_code(kit, client, lambda cmd, env, cwd: (calls.append(cmd), (0, "", ""))[1], tmp_path, clk)
    assert not ok
    assert calls == []  # bundle run was never invoked
    assert client.workspace.writes == []  # install record untouched
    events = _admin_code_events(capsys.readouterr().out)
    step = next(e for e in events if e["step"] == "admin_code")
    assert step["ok"] is False and step["wedged"] is True
    assert step["deployment_id"] == "dep-wedged" and step["stuck_seconds"] == 660
    assert step["change_id"] == _ADMIN_CHANGE and step["plan_run"] == _ADMIN_PLAN_RUN
    assert "databricks apps stop cap-admin" in step["fix"]
    assert "ops/recovery.py" in step["fix"] and "mode=apply" in step["fix"]
    assert _ADMIN_CHANGE in step["fix"] and _ADMIN_PLAN_RUN in step["fix"]


def test_admin_code_precheck_proceeds_when_pending_fresh(kit, tmp_path, capsys):
    """A pending deployment under 10 min old does not trip the wedge pre-check; normal bundle run + apps get succeeds and stamps record."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)
    fresh_ts = deploy.datetime.fromtimestamp(clk.wall - 120, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = {
        "active_deployment": _dep("dep-old"),
        "pending_deployment": _dep("dep-fresh", state="IN_PROGRESS", update_time=fresh_ts, message="Preparing source code"),
    }
    cmds = []

    def fake_runner(cmd, env, cwd):
        cmds.append(cmd[:4])
        if cmd[:3] == ["databricks", "apps", "get"]:
            return 0, json.dumps({"active_deployment": _dep("dep-fresh")}), ""
        return 0, "", ""

    assert _run_admin_code(kit, client, fake_runner, tmp_path, clk)
    assert cmds == [["databricks", "bundle", "run", "cap_admin"], ["databricks", "apps", "get", "cap-admin"]]
    assert json.loads(client.workspace.files[RECORD_AT])["admin_code_at"] is not None


def test_admin_code_recovers_after_bundle_run_error_and_transient_poll_errors(kit, tmp_path, capsys):
    """WaitGetDeploymentAppSucceeded aborts on 1 error: bounded poll tolerates up to 4 consecutive GetApp errors and stamps on new dep."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)
    t0 = deploy.datetime.fromtimestamp(clk.wall, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": _dep("dep-old")},  # pre-check
        {"active_deployment": _dep("dep-old"), "pending_deployment": _dep("dep-new", state="IN_PROGRESS", update_time=t0)},
        RuntimeError("transient 502"),
        RuntimeError("transient 503"),
        {"active_deployment": _dep("dep-old"), "pending_deployment": _dep("dep-new", state="IN_PROGRESS", update_time=t0)},
        {"active_deployment": _dep("dep-new"), "pending_deployment": None},
    ]
    cmds = []

    def failing_run(cmd, env, cwd):
        cmds.append(cmd[:4])
        return 1, "", "Error: GetDeployment 503 Service Unavailable"

    assert _run_admin_code(kit, client, failing_run, tmp_path, clk)
    assert cmds == [["databricks", "bundle", "run", "cap_admin"]]
    assert len(clk.slept) == 4
    events = _admin_code_events(capsys.readouterr().out)
    poll_ev = next(e for e in events if e["step"] == "admin_code_poll")
    assert poll_ev["ok"] is True and poll_ev["recovered"] is True and poll_ev["deployment_id"] == "dep-new"
    assert json.loads(client.workspace.files[RECORD_AT])["admin_code_at"] is not None


def test_admin_code_before_deployment_id_guard_refuses_stale_active_deployment(kit, tmp_path, capsys):
    """Same source_code_path on previous release's active_deployment (same deployment_id) must NEVER count as recovery."""
    clk = _FakeClock(wall_start=1_797_000_600.0)
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": _dep("dep-old")},  # pre-check captures before_dep_id="dep-old"
        {"active_deployment": _dep("dep-old"), "pending_deployment": None},  # post-failure: still dep-old!
    ]
    assert not _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "bundle run failed"), tmp_path, clk)
    assert client.workspace.writes == []
    events = _admin_code_events(capsys.readouterr().out)
    step = next(e for e in events if e["step"] == "admin_code")
    assert step["ok"] is False and "bundle run cap_admin failed" in step["reason"]


def test_admin_code_before_deployment_id_guard_refuses_when_pending_vanishes_leaving_old_active(kit, tmp_path, capsys):
    """If pending_deployment disappears mid-poll and active_deployment is still before_dep_id, fail closed (never stamp)."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)
    t0 = deploy.datetime.fromtimestamp(clk.wall, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": _dep("dep-old")},
        {"active_deployment": _dep("dep-old"), "pending_deployment": _dep("dep-new", state="IN_PROGRESS", update_time=t0)},
        {"active_deployment": _dep("dep-old"), "pending_deployment": None},
    ]
    assert not _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "bundle run failed"), tmp_path, clk)
    assert client.workspace.writes == []
    events = _admin_code_events(capsys.readouterr().out)
    step = next(e for e in events if e["step"] == "admin_code")
    assert step["ok"] is False and "without replacing the active deployment" in step["reason"]


def test_admin_code_recovers_immediately_when_new_deployment_id_replaced_stopped_app(kit, tmp_path, capsys):
    """When app had no active_deployment before apply (e.g. after `apps stop`), a brand-new deployment_id SUCCEEDED counts as recovery."""
    clk = _FakeClock(wall_start=1_797_000_600.0)
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": None, "pending_deployment": None},  # pre-check: stopped app
        {"active_deployment": _dep("dep-brand-new"), "pending_deployment": None},  # post-failure: already succeeded!
    ]
    assert _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "GetDeployment transient error"), tmp_path, clk)
    assert clk.slept == []
    assert json.loads(client.workspace.files[RECORD_AT])["admin_code_at"] is not None


def test_admin_code_guard_fails_closed_when_precheck_failed_and_no_pending_observed(kit, tmp_path, capsys):
    """If pre-check GET failed (before_ok=False) and no pending_deployment was observed, never guess an active_deployment is new."""
    clk = _FakeClock(wall_start=1_797_000_600.0)
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        RuntimeError("precheck failed"),
        {"active_deployment": _dep("dep-mystery"), "pending_deployment": None},
    ]
    assert not _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "bundle run failed"), tmp_path, clk)
    assert client.workspace.writes == []


def test_admin_code_poll_detects_wedge_after_10m_and_prints_recovery(kit, tmp_path, capsys):
    """If pending_deployment stays IN_PROGRESS without advancing update_time for 10 min during poll, emit wedged=True and stop."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)
    t0 = deploy.datetime.fromtimestamp(clk.wall, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": _dep("dep-old")},
        {"active_deployment": _dep("dep-old"),
         "pending_deployment": _dep("dep-stuck", state="IN_PROGRESS", update_time=t0, message="Preparing source code")},
    ]
    assert not _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "timed out"), tmp_path, clk)
    assert sum(clk.slept) == deploy.ADMIN_CODE_WEDGE_SECONDS
    assert client.workspace.writes == []
    events = _admin_code_events(capsys.readouterr().out)
    step = next(e for e in events if e["step"] == "admin_code")
    assert step["ok"] is False and step["wedged"] is True and step["deployment_id"] == "dep-stuck"
    assert "databricks apps stop cap-admin" in step["fix"]
    assert "ops/recovery.py" in step["fix"] and _ADMIN_CHANGE in step["fix"] and _ADMIN_PLAN_RUN in step["fix"]


def test_admin_code_poll_stops_immediately_on_failed_deployment(kit, tmp_path, capsys):
    """A real FAILED deployment stops immediately and directs the operator to inspect deployment logs (not wedged)."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)
    t0 = deploy.datetime.fromtimestamp(clk.wall, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": _dep("dep-old")},
        {"active_deployment": _dep("dep-old"), "pending_deployment": _dep("dep-bad", state="IN_PROGRESS", update_time=t0)},
        {"active_deployment": _dep("dep-old"),
         "pending_deployment": _dep("dep-bad", state="FAILED", update_time=t0, message="Build crashed")},
    ]
    assert not _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "err"), tmp_path, clk)
    assert len(clk.slept) == 1
    events = _admin_code_events(capsys.readouterr().out)
    step = next(e for e in events if e["step"] == "admin_code")
    assert step["ok"] is False and "wedged" not in step and step["state"] == "FAILED"
    assert "deployment logs" in step["reason"]


def test_admin_code_poll_fails_closed_after_max_consecutive_errors_without_leaking_body(kit, tmp_path, capsys):
    """More than ADMIN_CODE_MAX_POLL_ERRORS consecutive GetApp errors fail closed with exception class only (no response body)."""
    deploy = kit["deploy"]
    clk = _FakeClock(wall_start=1_797_000_600.0)
    t0 = deploy.datetime.fromtimestamp(clk.wall, tz=deploy.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    client = Client(workspace=Workspace({RECORD_AT: _owed_record()}))
    client.api_client.app_reply = [
        {"active_deployment": _dep("dep-old")},
        {"active_deployment": _dep("dep-old"), "pending_deployment": _dep("dep-x", state="IN_PROGRESS", update_time=t0)},
        ValueError("SECRET-BODY-DO-NOT-PRINT"),
    ]
    assert not _run_admin_code(kit, client, lambda cmd, env, cwd: (1, "", "err"), tmp_path, clk)
    assert len(clk.slept) == deploy.ADMIN_CODE_MAX_POLL_ERRORS + 1
    out = capsys.readouterr().out
    assert "ValueError" in out and "SECRET-BODY-DO-NOT-PRINT" not in out
