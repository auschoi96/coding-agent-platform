"""ops/bootstrap.py, the bootstrap notebook (M17 PR-4a-1: the release intake and its check; PR-4a-2: the kit's identities and access),
against a release of this tree with the workspace faked: the volume is a folder, and the client records every write."""

import base64
import hashlib
import importlib.util
import inspect
import json
import re
import shutil
import subprocess
import sys
import types
import warnings
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import databricks.sdk.version
import pytest
from databricks.sdk.errors import InternalError, NotFound, PermissionDenied, ResourceConflict
from databricks.sdk.service.iam import GrantRule

from conftest import OPS, REPO
from test_deploy import real_terraform

_spec = importlib.util.spec_from_file_location("bootstrap", OPS / "bootstrap.py")
bootstrap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bootstrap)

ADMIN = "admin@example.invalid"
ADMIN_ID = "4242"
CATALOG = "kit_catalog"
ACCOUNT = "0a1b2c3d-0000-4000-8000-00000000abcd"
NOW = datetime(2026, 11, 22, 12, tzinfo=timezone.utc)
SECRET = "the-minted-secret-VALUE-must-never-show"  # what the fake mints for cap-trial
MANAGER = GrantRule(role="roles/servicePrincipal.manager", principals=[f"users/{ADMIN}"])


class Widgets:
    def __init__(self, values):
        self.values = dict(values)

    def dropdown(self, name, default, choices, label):
        assert default in choices
        self.values.setdefault(name, default)

    def text(self, name, default, label):
        self.values.setdefault(name, default)

    def get(self, name):
        return self.values[name]

    def remove(self, name):
        if name not in self.values:
            raise ValueError(f"no widget {name}")  # dbutils raises when there's no such widget
        del self.values[name]


def stamp(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


class Clock:
    """The watch's clock: sleep() moves it on, and records each wait."""

    def __init__(self):
        self.t, self.waits, self.on_sleep = 0.0, [], None  # on_sleep: what happens elsewhere while the notebook waits

    def now(self):
        return self.t

    def sleep(self, s):
        self.waits.append(s)
        self.t += s
        if self.on_sleep:
            self.on_sleep(s)


DONE_LOGS = "\n".join([
    '{"step": "start", "t": 0.0, "release": "RELEASE", "env": "prod", "mode": "bootstrap"}',  # run-now puts the Job's --release here
    "Collecting databricks-sdk==0.168.0 (not cap-deploy's: never shown)",
    '{"step": "core_plan", "t": 1.0, "ok": true, "plan": {"create": 7}, "changes": ' + json.dumps([f"create resources.schemas.s{i}" for i in range(7)]) + "}",
    '{"step": "core_deploy", "t": 2.0, "ok": true}',
    '{"step": "done", "t": 3.0, "ok": true, "commit": "c", "target": "kit"}', ""])


class Workspace:
    """The calls the notebook makes, answered from a few dicts, with every write recorded. volumes.create makes the folder. A new SP
    gets its creator as Manager in its rule set, as the admin's create does."""

    def __init__(self, root: Path, admin=True, schema_owner=None, volume_owner=None, account=ACCOUNT, well_known=None):
        self.root, self.writes = root, []
        self.owners = {f"{CATALOG}.cap_ops": schema_owner} if schema_owner else {}
        self.volume_owners = {} if volume_owner is None else {bootstrap.VOLUME: volume_owner}  # each cap_ops volume's, by name
        groups = [SimpleNamespace(display="admins")] if admin else [SimpleNamespace(display="users")]
        self.config = SimpleNamespace(host="https://ws.example.invalid", account_id=account)
        self.get_workspace_id = lambda: 1234
        self.tracing = None  # the workspace's tracing config (None: it doesn't answer)
        self.warehouses = SimpleNamespace(list=lambda: [SimpleNamespace(id="wh1", name="Starter")], get=self.warehouse)
        self.well_known = well_known  # what /.well-known/databricks-config says the account is (None: it doesn't answer)
        self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name=ADMIN, id=ADMIN_ID, groups=groups))
        self.metastore_owner = "account users"  # an FE metastore's: every account user is a metastore admin
        self.metastores = SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name=CATALOG),
                                          summary=lambda: SimpleNamespace(owner=self.metastore_owner))
        self.storage = "s3://bucket/kit"
        self.catalogs = SimpleNamespace(get=self.catalog)
        self.schemas = SimpleNamespace(get=self.schema, create=self.create_schema, list=self.list_schemas)
        # PR-4a-4's pre-flight reads: a workspace where every check is good, unless a test says otherwise
        self.previews = {k: True for k in bootstrap.PREVIEWS}
        self.explicit_previews = set(self.previews)  # the keys with a value of their own in this workspace; the rest follow a default (J)
        self.workspace_settings_v2 = SimpleNamespace(
            list_workspace_settings_metadata=lambda: [SimpleNamespace(name=k, display_name=f"Title of {k}",
                                                                      preview_phase="GA" if k == "ai_gateway_ga_ws" else "BETA")
                                                      for k in self.previews],
            get_public_workspace_setting=lambda name: SimpleNamespace(
                effective_boolean_val=SimpleNamespace(value=self.previews[name]),
                boolean_val=SimpleNamespace(value=self.previews[name]) if name in self.explicit_previews else None))
        self.known_tables = {"other_catalog.traces.unity_gateway_otel_spans"}  # a test adds one in the kit's catalog
        self.extra_schemas: dict[str, list] = {}  # catalog -> [(name, owner)], besides the ones the notebook made
        self.files: dict[str, bytes] = {}  # workspace files by path (cap-deploy's install record), read with workspace.export
        self.deploy_jobs: dict[int, dict] = {}  # the Jobs API 2.2's jobs, by ID (install's cap-deploy Job)
        self.job_acl_extra: list = []  # direct permissions someone added to a Job, besides its owner's
        self.command_center: str | None = None  # cap-admin's service principal (apps get), or None: no app yet (M7)
        self.command_center_error = None  # an error apps get raises
        self.app_url = {"url": "https://cap-admin-1234.example.invalid"}  # what apps get says of its address (J's upgrade links to it)
        self.acl_puts_ignored = False  # a PUT of a Job's permissions that doesn't take
        self.acl_patches_ignored = False  # a PATCH of them that doesn't take
        self.drop_on_read: str | None = None  # a settings field the Jobs API leaves out when read back
        self.api_paths: list[str] = []
        self.jobs_page_size = 0  # when set, jobs/list answers that many a page
        self.fail_reset = False
        self.job_runs: dict[int, dict] = {}  # run ID -> the states runs/get answers in turn, the task's run ID and its logs
        self.active_runs: list[dict] = []  # what runs/list with active_only answers
        self.next_run = {"states": [("PENDING", None), ("RUNNING", None), ("TERMINATED", "SUCCESS")], "logs": DONE_LOGS}
        self.run_now_params: list[dict] = []  # each run-now's job_parameters (PR-4b-4)
        self.removal_keeps_record = False  # a removal that succeeds but leaves the record (PR-4b-4's read-back)
        self.removal_fails_after_record = False  # a removal that fails after it deleted the record, which it does last
        self.now_ms = int(NOW.timestamp() * 1000)  # a run's end_time, as the notebook's clock sees it
        self.clock = Clock()
        self.logs_truncated = False
        self.workspace = SimpleNamespace(export=self.export_file, import_=self.import_file)
        self.garble_import = False  # the import stores something else than it was given
        self.fail_jobs_list = False
        self.tables = SimpleNamespace(list=self.list_tables, get=self.table,
                                      exists=lambda full_name: SimpleNamespace(table_exists=full_name in self.known_tables))
        self.expiry_rows: list[dict] = []  # cap_obs.secret_expiry's rows (append-only), written by the notebook's INSERT
        self.approval_rows: list[dict] = []  # cap_obs.change_approvals_v1's rows the notebook's approve inserted (PR-2b-3b)
        self.approvals_table_id = "0a0b0c0d-1111-4222-8333-444455556666"  # tables/get's answer for the approvals table
        self.approvals_history = 1  # DESCRIBE HISTORY's commits on it: version 0 its CREATE TABLE, then appends
        self.approvals_first_version = 0  # where that history starts (a log cleaned up starts later)
        self.approvals_properties = {"delta.appendOnly": "true", "delta.enableRowTracking": "true", "delta.autoOptimize.autoCompact": "false",
                                     "delta.logRetentionDuration": "interval 3650 days"}  # DESCRIBE DETAIL's, as Terraform makes it
        self.statements: list[tuple[str, dict]] = []  # every statement the notebook ran, with its parameters
        self.statement_states = ["SUCCEEDED"]  # the states execute_statement, then get_statement, answer in turn
        self.gate_rows = [("job-77", "regression", "change:chg-7", "2026-12-01 10:00:00")]  # harbor_gate_results: run_id, verdict, variant, gated_at
        self.cancelled: list[str] = []
        self.statement_execution = SimpleNamespace(execute_statement=self.execute_statement, get_statement=self.get_statement,
                                                   cancel_execution=self.cancelled.append)
        self.missing_models: set[str] = set()
        self.registered_models = SimpleNamespace(get=self.model)
        self.refused: set[str] = set()  # API families that answer PermissionDenied
        self.ai_gateway = SimpleNamespace(list_model_services=lambda parent: iter([]), get_mcp_service=self.mcp)
        self.postgres = SimpleNamespace(list_projects=lambda: [SimpleNamespace(name="projects/other")])
        self.ip_lists: list = []
        self.ip_access_lists = SimpleNamespace(list=lambda: list(self.ip_lists))
        self.sandbox = SimpleNamespace(list_sandboxes=self.sandboxes)
        self.users = SimpleNamespace(list=lambda filter: [SimpleNamespace()] if filter == f'userName eq "{ADMIN}"' else [])
        self.alerts_v2 = SimpleNamespace(list_alerts=lambda: iter([SimpleNamespace(), SimpleNamespace()]))
        self.genie = SimpleNamespace(list_spaces=lambda: SimpleNamespace(spaces=None))
        self.apps = SimpleNamespace(list=lambda: iter([]))
        self.coding_agent_configs: dict = {}
        # what account users hold, which every principal inherits (an FE metastore's system schemas)
        self.everyone = {"system.ai": {"EXECUTE", "USE_SCHEMA"}, "system.ai_gateway": {"USE_SCHEMA", "SELECT"},
                         "system.billing": {"USE_SCHEMA", "SELECT"}, "system.lakeflow": {"USE_SCHEMA", "SELECT"}}
        self.refuse_grants: set[str] = set()  # securables whose grants you can't change
        self.refuse_grant_if = None  # J: (full name, principal) -> True for a grant that's refused, so one line of a list can fail
        self.grant_bodies: list[tuple] = []  # J: every grant PATCH's payload, (securable, full name, body), refused or not
        self.refuse_reads: set[str] = set()  # securables whose grants you can't even read
        self.volumes = SimpleNamespace(read=self.volume, create=self.create_volume)
        self.sps: dict[str, list] = {}
        self.service_principals = SimpleNamespace(list=self.list_sps, create=self.create_sp)
        self.admin_members: list[str] = []
        self.groups = SimpleNamespace(list=self.list_groups, patch=self.patch_group)
        self.rule_sets: dict[str, tuple[str, list]] = {}
        self.conflicts = 0
        self.account_access_control_proxy = SimpleNamespace(get_rule_set=self.get_rule_set, update_rule_set=self.update_rule_set)
        self.account_groups: dict[str, dict] = {}  # the account's groups, by SCIM ID, as the workspace's account-SCIM proxy answers
        self.grants: dict[tuple, set] = {}
        self.api_client = SimpleNamespace(do=self.api)
        self.uc_secrets: dict[str, SimpleNamespace] = {}
        self.stored_values: dict[str, str] = {}
        self.fail_store = False
        self.secrets_uc = SimpleNamespace(get_secret=self.get_secret, create_secret=self.create_secret)
        self.sp_secrets: dict[str, dict] = {}
        self.service_principal_secrets_proxy = SimpleNamespace(create=self.mint, list=self.list_sp_secrets, delete=self.delete_sp_secret)

    def catalog(self, name):
        if name != CATALOG:
            raise NotFound(f"no catalog {name}")
        return SimpleNamespace(name=name, owner="catalog-owner", storage_root=self.storage, storage_location=self.storage)

    def export_file(self, path, format=None):
        if "workspace" in self.refused:
            raise PermissionDenied(f"a response body about {path}")
        if path not in self.files:
            raise NotFound(f"Path ({path}) doesn't exist.")
        return SimpleNamespace(content=base64.b64encode(self.files[path]).decode())

    def import_file(self, path, content=None, format=None, overwrite=False):
        if "workspace write" in self.refused:
            raise PermissionDenied(f"a response body about {path}")
        assert format.value == "RAW" and overwrite is True
        self.files[path] = base64.b64decode(content)
        if self.garble_import:
            self.files[path] = self.files[path].replace(b'"started"', b'"finished"')
        self.writes.append(("workspace import", path))

    def list_schemas(self, catalog_name):
        made = [(k.split(".")[1], v) for k, v in self.owners.items() if k.startswith(catalog_name + ".")]
        listed = [("information_schema", "System user"), ("default", "catalog-owner")] + made + self.extra_schemas.get(catalog_name, [])
        return [SimpleNamespace(name=n, owner=o) for n, o in listed]

    def execute_statement(self, statement, warehouse_id, wait_timeout, parameters):
        assert warehouse_id == "wh1" and wait_timeout == "50s"
        params = {p.name: p.value for p in parameters}
        self.statements.append((statement, params))
        rows = None
        if statement.startswith("SELECT count(*) FROM IDENTIFIER(:tbl) WHERE change_id"):  # an approval read back (PR-2b-3b)
            rows = [[str(sum(1 for r in self.approval_rows if r["change_id"] == params["change_id"] and r["sha"] == params["sha"]))]]
        elif statement.startswith("SELECT count(*) FROM IDENTIFIER(:tbl)"):
            rows = [[str(sum(1 for r in self.expiry_rows if r["secret_id"] == params["secret_id"]))]]
        elif statement.startswith("SELECT verdict, variant, CAST(gated_at AS STRING)"):  # an approval's linked eval run
            if "gates" in self.refused:
                raise PermissionDenied("a response body, LEAKED-TEXT")
            matched = [r for r in self.gate_rows if r[0] == params["run"]][-1:]  # the fake's rows are each run's latest
            rows = []
            for r in matched:
                if len(r) == 4:
                    rows.append([r[1], r[2], r[3], "[]", "worse", "", ""])
                else:
                    rows.append(list(r[1:]))
        elif statement.startswith("INSERT INTO IDENTIFIER(:tbl) (change_id"):  # an approval (PR-2b-3b)
            self.approval_rows.append({k: v for k, v in params.items() if k != "tbl"})
        elif statement.startswith("INSERT INTO IDENTIFIER(:tbl)"):
            self.expiry_rows.append({k: v for k, v in params.items() if k != "tbl"})
        self.statement_rows = rows
        return self.get_statement("s1")

    def get_statement(self, statement_id):
        from databricks.sdk.service.sql import StatementState
        state = self.statement_states.pop(0) if len(self.statement_states) > 1 else self.statement_states[0]
        error = SimpleNamespace(message="[TABLE_OR_VIEW_NOT_FOUND] a line\nmore") if state == "FAILED" else None
        return SimpleNamespace(statement_id=statement_id, status=SimpleNamespace(state=StatementState(state), error=error),
                               result=SimpleNamespace(data_array=self.statement_rows) if state == "SUCCEEDED" else None)

    def list_tables(self, catalog_name, schema_name):
        return [SimpleNamespace(full_name=t) for t in sorted(self.known_tables) if t.startswith(f"{catalog_name}.{schema_name}.")]

    def table(self, full_name):
        if full_name not in self.known_tables:
            raise NotFound(f"no table {full_name}")
        return SimpleNamespace(full_name=full_name)

    def model(self, full_name):
        if full_name.removeprefix("system.ai.databricks-") in self.missing_models:
            raise NotFound(f"Routine or Model '{full_name}' does not exist.")

    def mcp(self, name):
        if "mcp" in self.refused:
            raise NotFound(name)
        return SimpleNamespace(name=name)

    def sandboxes(self, page_size):
        if "sandbox" in self.refused:
            raise PermissionDenied("Sandboxes aren't enabled")
        return iter([])

    def effective(self, securable, full, principal):
        """Direct grants on the securable and its parents, plus what account users hold there."""
        parts = full.split(".")
        have = set()
        for i in range(1, len(parts) + 1):
            prefix = ".".join(parts[:i])
            have |= self.everyone.get(prefix, set())
            have |= set().union(*[v for (_, f, p), v in self.grants.items() if f == prefix and p == principal])
        return have

    def schema(self, full_name):
        if full_name not in self.owners:
            raise NotFound(full_name)
        return SimpleNamespace(owner=self.owners[full_name])

    def create_schema(self, name, catalog_name, comment):
        self.writes.append(("schema", f"{catalog_name}.{name}"))
        self.owners[f"{catalog_name}.{name}"] = ADMIN

    def volume(self, name):
        if name.split(".")[-1] not in self.volume_owners:
            raise NotFound(name)
        return SimpleNamespace(owner=self.volume_owners[name.split(".")[-1]])

    def create_volume(self, catalog_name, schema_name, name, volume_type, comment):
        assert volume_type == bootstrap.VolumeType.MANAGED
        self.writes.append(("volume", f"{catalog_name}.{schema_name}.{name}"))
        self.volume_owners[name] = ADMIN
        (self.root / catalog_name / schema_name / name).mkdir(parents=True)

    def add_sp(self, name, manager=ADMIN):
        n = sum(len(v) for v in self.sps.values()) + 1
        sp = SimpleNamespace(display_name=name, application_id=f"00000000-0000-4000-8000-{n:012d}", id=str(1000 + n))
        self.sps.setdefault(name, []).append(sp)
        self.rule_sets[rule_set_of(sp.application_id)] = ("e0", [GrantRule(role=MANAGER.role, principals=[f"users/{manager}"])])
        return sp

    def list_sps(self, filter):
        return list(self.sps.get(re.fullmatch(r'displayName eq "(.+)"', filter)[1], []))

    def create_sp(self, display_name, active):
        assert active is True
        self.writes.append(("sp", display_name))
        return self.add_sp(display_name)

    def list_groups(self, filter, attributes):
        assert filter == 'displayName eq "admins"'
        return [SimpleNamespace(id="g-admins", members=[SimpleNamespace(value=v) for v in self.admin_members])]

    def patch_group(self, id, operations, schemas):
        for op in operations:
            assert op.op == bootstrap.PatchOp.ADD and op.path == "members"
            self.admin_members.extend(v["value"] for v in op.value)
        self.writes.append(("admins", id))

    def get_rule_set(self, name, etag):
        current, rules = self.rule_sets[name]
        return SimpleNamespace(name=name, etag=current, grant_rules=[GrantRule(role=r.role, principals=list(r.principals)) for r in rules])

    def update_rule_set(self, name, rule_set):
        current, _ = self.rule_sets[name]
        if self.conflicts:
            self.conflicts -= 1
            self.rule_sets[name] = (current + "+", self.rule_sets[name][1])
            raise ResourceConflict("the etag moved")
        if rule_set.etag != current:
            raise ResourceConflict("stale etag")
        self.rule_sets[name] = (current + "'", rule_set.grant_rules)
        self.writes.append(("rule set", name))

    def warehouse(self, id):
        if id != "wh1":
            raise NotFound(f"no warehouse {id}")
        return SimpleNamespace(id=id)

    def add_account_group(self, name, manager=None) -> str:
        gid = str(9000 + len(self.account_groups))
        self.account_groups[gid] = {"id": gid, "displayName": name, "members": []}
        self.rule_sets[f"accounts/{ACCOUNT}/groups/{gid}/ruleSets/default"] = (
            "g0", [GrantRule(role="roles/group.manager", principals=[f"users/{manager}"])] if manager else [])
        return gid

    def account_scim(self, method, path, query, body):
        if "account groups" in self.refused or (method == "POST" and "account group create" in self.refused) or (
                method == "PATCH" and "account group members" in self.refused):
            raise PermissionDenied(f"a response body about {path}")
        if method == "GET" and path == bootstrap.ACCOUNT_GROUPS:
            name = re.fullmatch(r'displayName eq "(.+)"', query["filter"])[1]
            wanted = query["attributes"].split(",")  # only what was asked for: a list read never shows members unless asked
            return {"Resources": [{k: g[k] for k in wanted} for g in self.account_groups.values()  # SCIM's eq ignores case
                                  if g["displayName"].lower() == name.lower()]}
        if method == "POST":
            assert body["schemas"] == [bootstrap.GROUP_SCHEMA] and set(body) == {"schemas", "displayName"}
            gid = self.add_account_group(body["displayName"], manager=ADMIN)  # a workspace admin gets Manage on groups they create
            self.writes.append(("account group", body["displayName"]))
            return json.loads(json.dumps(self.account_groups[gid]))
        gid = path.rsplit("/", 1)[1]
        if method == "PATCH":
            assert body["schemas"] == [bootstrap.PATCH_OP]
            for op in body["Operations"]:
                assert op["op"] == "add"
                self.account_groups[gid]["members"] += [{**m, "$ref": f"Users/{m['value']}"} for m in op["value"]["members"]]
            self.writes.append(("account group members", gid))
            return None
        return json.loads(json.dumps(self.account_groups[gid]))

    def api(self, method, path, query=None, body=None):
        self.api_paths.append(f"{method} {path}")
        if path.startswith(bootstrap.ACCOUNT_GROUPS):
            return self.account_scim(method, path, query, body)
        if path == "/api/2.2/jobs/list":
            if self.fail_jobs_list:
                raise PermissionDenied("a response body about jobs")
            named = [j for j in self.deploy_jobs.values() if j["settings"]["name"].lower() == query["name"].lower()]
            if not self.jobs_page_size:
                return {"jobs": named}
            start = int(query.get("page_token") or 0)
            more = start + self.jobs_page_size < len(named)
            return {"jobs": named[start:start + self.jobs_page_size], "has_more": more,
                    **({"next_page_token": str(start + self.jobs_page_size)} if more else {})}
        if path == "/api/2.2/jobs/create":
            job_id = 1000 + len(self.deploy_jobs)
            self.deploy_jobs[job_id] = {"job_id": job_id, "creator_user_name": ADMIN, "settings": {**json.loads(json.dumps(body)),
                                                                                                  "format": "MULTI_TASK"}}
            self.writes.append(("job create", job_id))
            return {"job_id": job_id}
        if path == "/api/2.2/jobs/reset":
            if self.fail_reset:
                raise PermissionDenied("User is not allowed to reset job")
            self.deploy_jobs[body["job_id"]]["settings"] = {**json.loads(json.dumps(body["new_settings"])), "format": "MULTI_TASK"}
            self.writes.append(("job reset", body["job_id"]))
            return {}
        if path == "/api/2.2/jobs/update":  # remove's pause of the nightly drift check: new_settings' top-level fields replace the Job's
            self.deploy_jobs[body["job_id"]]["settings"].update(json.loads(json.dumps(body["new_settings"])))
            self.writes.append(("job update", body["job_id"]))
            return {}
        if path == "/api/2.2/jobs/runs/list":
            if query.get("active_only") != "true":  # every run, newest first (PR-4b-4's "the Job's latest run")
                return {"runs": [{"run_id": i} for i in sorted(self.job_runs, reverse=True)][:int(query.get("limit", 25))]}
            return {"runs": [r for r in self.active_runs if r["job_id"] == query["job_id"]]}
        if path == "/api/2.2/jobs/run-now":
            run_id = 5000 + 2 * len(self.job_runs)
            params = self.deploy_jobs[body["job_id"]]["settings"]["tasks"][0]["python_wheel_task"]["parameters"]
            given = body.get("job_parameters") or {}
            logs = self.next_run["logs"]
            logs = logs(given) if callable(logs) else logs.replace("RELEASE", params[params.index("--release") + 1])  # J: a plan of a drafted change
            self.job_runs[run_id] = {"states": list(self.next_run["states"]), "logs": logs, "task": run_id + 1, "end": self.now_ms,
                                     "params": [{"name": k, "value": v} for k, v in given.items()], "job": body["job_id"]}
            self.run_now_params.append(given)
            succeeds = self.next_run["states"][-1][1] == "SUCCESS"
            if given.get("mode") == "remove" and given.get("dry_run") == "false" and not self.removal_keeps_record and (
                    succeeds or self.removal_fails_after_record):
                for f in [f for f in self.files if f.endswith("/.cap-deploy/install.json")]:
                    del self.files[f]
            self.writes.append(("run now", body["job_id"]))
            return {"run_id": run_id}
        if path == "/api/2.2/jobs/runs/get":
            r = self.job_runs[query["run_id"]]
            state, code = r["states"].pop(0) if len(r["states"]) > 1 else r["states"][0]
            return {"run_id": query["run_id"], "tasks": [{"run_id": r["task"]}], **({"job_parameters": r["params"]} if "params" in r else {}),
                    **({"job_id": r["job"]} if "job" in r else {}),
                    **({"end_time": r["end"]} if r.get("end") else {}), **({"start_time": r["start"]} if r.get("start") else {}),
                    "status": {"state": state, **({"termination_details": {"code": code}} if code else {})}}
        if path == "/api/2.2/jobs/runs/get-output":
            return {"logs": next(r["logs"] for r in self.job_runs.values() if r["task"] == query["run_id"]),
                    **({"logs_truncated": True} if self.logs_truncated else {})}
        if path == "/api/2.2/jobs/get":
            job = json.loads(json.dumps(self.deploy_jobs[query["job_id"]]))
            job["settings"].pop(self.drop_on_read, None)
            return job
        if path == f"/api/2.0/apps/{bootstrap.COMMAND_CENTER}":
            if self.command_center_error:
                raise self.command_center_error
            if self.command_center is None:
                raise NotFound(f"App with name {bootstrap.COMMAND_CENTER} does not exist")
            return {"name": bootstrap.COMMAND_CENTER, "service_principal_client_id": self.command_center, **self.app_url}
        found = re.fullmatch(r"/api/2.0/permissions/jobs/(\d+)", path)
        if found and method == "PUT":  # sets the direct permissions; the notebook sends only the owner's
            owner = self.deploy_jobs[int(found[1])]["creator_user_name"]
            assert body == {"access_control_list": [{"user_name": owner, "permission_level": "IS_OWNER"}]}, body
            self.writes.append(("job acl put", int(found[1])))
            if not self.acl_puts_ignored:
                self.job_acl_extra = []
            return {}
        if found and method == "PATCH":  # adds direct permissions
            self.writes.append(("job acl patch", int(found[1]), json.dumps(body, sort_keys=True)))
            for e in [] if self.acl_patches_ignored else body["access_control_list"]:
                who = {k: v for k, v in e.items() if k != "permission_level"}
                self.job_acl_extra.append({**who, "all_permissions": [{"permission_level": e["permission_level"], "inherited": False}]})
            return {}
        if found:
            owner = self.deploy_jobs[int(found[1])]["creator_user_name"]
            return {"access_control_list": [
                {"user_name": owner, "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]},
                {"group_name": "admins", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": True,
                                                              "inherited_from_object": ["/jobs/"]}]}] + self.job_acl_extra}
        if path == "/api/ai-gateway/v2/tracing-config/workspace/1234":
            if self.tracing is None:
                raise NotFound(path)
            return self.tracing
        if path == "/api/ai-gateway/v2/coding-agent-configs":
            return self.coding_agent_configs
        found = re.fullmatch(r"/api/2.1/unity-catalog/(?:effective-)?permissions/(\w+)/(.+)", path)
        if found and found[2] in self.refuse_reads:
            raise PermissionDenied(f"User does not have MANAGE on '{found[2]}'")
        found = re.fullmatch(r"/api/2.1/unity-catalog/effective-permissions/(\w+)/(.+)", path)
        if found:
            securable, full = found.groups()
            if securable == "table" and full not in self.known_tables:
                raise NotFound(f"no table {full}")
            if securable == "volume" and full.split(".")[-1] not in self.volume_owners:
                raise NotFound(f"no volume {full}")
            have = sorted(self.effective(securable, full, query["principal"]))
            return {"privilege_assignments": [{"principal": "account users", "privileges": [{"privilege": p} for p in have]}]}
        if path == f"/api/2.1/unity-catalog/tables/{CATALOG}.cap_obs.change_approvals_v1":
            return {"table_id": self.approvals_table_id}
        if method == "POST" and path == "/api/2.0/sql/statements":  # the release's approvals.sql: the table's detail and history
            assert body["warehouse_id"] == "wh1" and body["statement"].startswith(("DESCRIBE DETAIL `", "DESCRIBE HISTORY `"))
            if body["statement"].startswith("DESCRIBE DETAIL"):
                columns, data = ["format", "properties"], [["delta", json.dumps(self.approvals_properties)]]
            else:
                columns = ["version", "timestamp", "userId", "userName", "operation", "operationParameters"]
                first = self.approvals_first_version
                data = [[str(v), "2026-11-28T09:00:00.000+00:00", "1", ADMIN, *(("CREATE TABLE", json.dumps({"isManaged": "true"})) if v == 0
                                                                               else ("WRITE", json.dumps({"mode": "Append"})))]
                        for v in range(first, first + self.approvals_history)]
            return {"statement_id": "s9", "status": {"state": "SUCCEEDED"}, "manifest": {"schema": {"columns": [{"name": c} for c in columns]}},
                    "result": {"data_array": data}}
        if path == "/.well-known/databricks-config":
            if self.well_known is None:
                raise NotFound(path)
            return {"account_id": self.well_known, "workspace_id": "1"}
        securable, full = re.fullmatch(r"/api/2.1/unity-catalog/permissions/(\w+)/(.+)", path).groups()
        if securable == "volume" and full.split(".")[-1] not in self.volume_owners:  # a securable that isn't there
            raise NotFound(f"no volume {full}")
        if method == "GET":
            have = sorted(self.grants.get((securable, full, query["principal"]), set()))
            return {"privilege_assignments": [{"principal": query["principal"], "privileges": have}] if have else []}
        self.grant_bodies.append((securable, full, json.loads(json.dumps(body))))
        if full in self.refuse_grants or (self.refuse_grant_if and any(self.refuse_grant_if(full, c["principal"]) for c in body["changes"])):
            raise PermissionDenied(f"User does not have MANAGE on {securable} '{full}'")
        for change in body["changes"]:
            self.grants.setdefault((securable, full, change["principal"]), set()).update(change["add"])
            self.writes.append(("grant", securable, full, change["principal"], tuple(change["add"])))
        return {}

    def get_secret(self, full_name, include_value):
        assert include_value is False
        if full_name not in self.uc_secrets:
            raise NotFound(full_name)
        return self.uc_secrets[full_name]

    def create_secret(self, secret):
        if self.fail_store:
            raise InternalError(f"refused {secret.value}")  # an error text holding the value must not reach the output either
        full = f"{secret.catalog_name}.{secret.schema_name}.{secret.name}"
        self.uc_secrets[full] = SimpleNamespace(full_name=full, comment=secret.comment)
        self.stored_values[full] = secret.value
        self.writes.append(("uc secret", full, secret.expire_time.ToJsonString() if secret.expire_time else None))

    def mint(self, service_principal_id, lifetime):
        expire = stamp(NOW + timedelta(seconds=int(lifetime.removesuffix("s"))))
        secret_id = f"secret-{len(self.sp_secrets.get(service_principal_id, {})) + 1}"
        self.sp_secrets.setdefault(service_principal_id, {})[secret_id] = expire
        self.writes.append(("sp secret", service_principal_id))
        return SimpleNamespace(id=secret_id, secret=SECRET, expire_time=expire)

    def list_sp_secrets(self, service_principal_id):
        return [SimpleNamespace(id=k, expire_time=v) for k, v in self.sp_secrets.get(service_principal_id, {}).items()]

    def delete_sp_secret(self, service_principal_id, secret_id):
        del self.sp_secrets[service_principal_id][secret_id]
        self.writes.append(("deleted sp secret", service_principal_id, secret_id))


def rule_set_of(application_id: str) -> str:
    return f"accounts/{ACCOUNT}/servicePrincipals/{application_id}/ruleSets/default"


@pytest.fixture
def ws(tmp_path):
    return Workspace(tmp_path / "Volumes")


def inbox(ws) -> Path:
    return ws.root / CATALOG / "cap_ops" / "releases"


def run(ws, mode="prepare", release="", source=None, token_check=lambda client_id, secret: None, now=NOW, **widgets):
    """One run of the notebook. source is what the Workspace export of the notebook returns (None: it couldn't be read)."""
    recovery = widgets.pop("recovery", mode not in bootstrap.MAIN_MODES)  # the recovery notebook's modes run there
    if recovery:
        source = RECOVERY_SOURCES.get(source, source)  # this release's recovery notebook, which checks itself against ops/recovery.py
    out = bootstrap.main(SimpleNamespace(widgets=Widgets({"mode": mode, "release": release, **widgets})), ws, volumes=ws.root,
                         own_source=lambda: source, token_check=token_check, now=now, clock=ws.clock.now, sleep=ws.clock.sleep,
                         recovery=recovery)
    return out, {row["step"]: row["result"] for row in out["rows"]}


RECOVERY_SOURCES: dict[str, str] = {}  # notebook(kit)'s text -> that release's ops/recovery.py, filled by notebook()


def ready(ws, kit, data=None, name="cap-kit-upload.zip") -> Path:
    """The volume made by a prepare run, and a zip uploaded to it."""
    if not inbox(ws).exists():
        run(ws)
    path = inbox(ws) / name
    path.write_bytes(data if data is not None else kit["zip"].read_bytes())
    return path


def notebook(kit) -> str:
    text = (kit["release"] / "ops/bootstrap.py").read_text()
    RECOVERY_SOURCES[text] = (kit["release"] / bootstrap.RECOVERY_NOTEBOOK).read_text()
    return text


def zip_of(release: Path, out: Path, edit=None, extra=None) -> bytes:
    """A zip of a release folder's files, with edit(path, data) changing any file's bytes and extra {path: bytes} added."""
    with zipfile.ZipFile(out, "w") as z:
        for path in sorted(p for p in release.rglob("*") if p.is_file()):
            name = path.relative_to(release).as_posix()
            data = path.read_bytes()
            z.writestr(name, edit(name, data) if edit else data)
        for name, data in (extra or {}).items():
            z.writestr(name, data)
    return out.read_bytes()


def test_the_notebook_is_databricks_notebook_source_and_installs_the_sdk_these_tests_use():
    text = (OPS / "bootstrap.py").read_text()
    assert text.startswith("# Databricks notebook source\n")
    pins = re.findall(r"databricks-sdk==[0-9.]+", text)
    assert set(pins) == {f"databricks-sdk=={databricks.sdk.version.__version__}"} and len(pins) == 2  # the %pip cell and SDK_PIN
    assert pins[0] in (REPO / ".github/workflows/ops-tests.yml").read_text()


def last_cell(back: int = 1) -> str:
    return (OPS / "bootstrap.py").read_text().split("# COMMAND ----------\n")[-back]


def test_the_widgets_cell_makes_every_widget_main_reads_with_the_notebooks_dbutils(monkeypatch):
    """Clean room 4a: widgets made only in main's cell, which ends with dbutils.notebook.exit, never reached the bar. A cell of its
    own, before it, makes them with the notebook's dbutils; main reads the same names."""
    import databricks.sdk

    made = []
    widgets = SimpleNamespace(dropdown=lambda name, default, *a: made.append((name, default)),
                              text=lambda name, default, *a: made.append((name, default)))
    client = SimpleNamespace(metastores=SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name="kit_cat")))
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda: client)
    exec(last_cell(2), {"dbutils": SimpleNamespace(widgets=widgets), "make_widgets": bootstrap.make_widgets})
    assert made[0] == ("mode", "check") and ("catalog", "kit_cat") in made
    assert [n for n, _ in made] == list(bootstrap.MAIN_WIDGETS) and "MAIN_WIDGETS" in inspect.getsource(bootstrap.main)
    exec(last_cell(2), {"make_widgets": lambda *a: made.append("again")})  # outside a notebook, nothing
    assert "again" not in made


def test_the_last_cell_runs_main_with_the_notebooks_own_dbutils(monkeypatch):
    """Clean room 4a: run interactively on serverless, databricks.sdk.runtime's dbutils is RemoteDbUtils, whose widgets never reach
    the notebook's widget bar. The last cell passes the notebook's own dbutils to main, and exits with main's outcome."""
    import databricks.sdk

    exited, seen = [], {}
    notebook = SimpleNamespace(notebook=SimpleNamespace(exit=exited.append))
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda: "client")

    def fake_main(dbutils, client, own_source):
        seen.update(dbutils=dbutils, client=client, source=own_source())
        return {"mode": "check"}

    exec(last_cell(), {"__name__": "__main__", "dbutils": notebook, "main": fake_main, "own_source": lambda d, w: (d, w), "json": json})
    assert seen == {"dbutils": notebook, "client": "client", "source": (notebook, "client")} and exited == ['{"mode": "check"}']
    assert not re.search(r"^\s*(from databricks\.sdk\.runtime |import databricks\.sdk\.runtime)", (OPS / "bootstrap.py").read_text(), re.M)


def test_the_last_cell_does_nothing_outside_a_notebook():
    ran = []
    exec(last_cell(), {"__name__": "__main__", "main": lambda *a, **k: ran.append(a), "json": json})
    assert ran == [] and not hasattr(bootstrap, "notebook_dbutils")


def ui_import(text: str) -> str:
    """What an import in the workspace UI makes of the notebook, as clean room 4a's export showed: an environment block after the first
    line, the %python restart cell made a plain cell, and no last newline."""
    lines = text.split("\n")
    lines[1:1] = ["# /// script", "# [tool.databricks.environment]", '# environment_version = "6"', "# ///"]
    joined = "\n".join(lines)
    assert joined.count("# MAGIC %python\n# MAGIC dbutils.library.restartPython()") == 1
    return joined.replace("# MAGIC %python\n# MAGIC dbutils.library.restartPython()", "dbutils.library.restartPython()").rstrip("\n")


def test_a_notebook_imported_in_the_ui_is_still_this_releases(tmp_path):
    """Clean room 4a: prepare stopped "this notebook isn't this release's" for the release's own notebook, imported in the UI."""
    (tmp_path / "ops").mkdir()
    text = (OPS / "bootstrap.py").read_text()
    (tmp_path / "ops" / "bootstrap.py").write_text(text)
    imported = ui_import(text)
    assert imported != text and bootstrap.same_notebook(imported, tmp_path) and bootstrap.same_notebook(text, tmp_path)
    assert not bootstrap.same_notebook(imported.replace("DRY_RUN_HOURS = ", "DRY_RUN_HOURS = 1 + ", 1), tmp_path)  # a real change
    assert not bootstrap.same_notebook(imported.replace("dbutils.library.restartPython()", "pass", 1), tmp_path)
    moved = text.replace("# COMMAND ----------\n", "# COMMAND ----------\n# /// script\n# x\n# ///\n", 1)  # not after line 1: kept
    assert not bootstrap.same_notebook(moved, tmp_path)
    extra = imported.replace('# environment_version = "6"\n', '# environment_version = "6"\n# dependencies = ["other"]\n', 1)
    assert not bootstrap.same_notebook(extra, tmp_path)  # a block with more than the UI writes is compared, so it differs
    md = imported.replace("# MAGIC %md\n# MAGIC # Coding-agent platform kit: the admin steps", "%md\n# Coding-agent platform kit: the admin steps", 1)
    assert md != imported and not bootstrap.same_notebook(md, tmp_path)  # only %python cells are unwrapped


def test_the_widgets_cell_shows_only_an_errors_class(monkeypatch, capsys):
    import databricks.sdk

    def refused():
        raise PermissionDenied("a response body about the metastore")

    client = SimpleNamespace(metastores=SimpleNamespace(current=refused))
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda: client)
    widgets = SimpleNamespace(dropdown=lambda *a: None, text=lambda *a: None)
    exec(last_cell(2), {"dbutils": SimpleNamespace(widgets=widgets), "make_widgets": bootstrap.make_widgets})
    out = capsys.readouterr().out
    assert "PermissionDenied" in out and "response body" not in out


def test_check_only_reads(ws):
    out, results = run(ws, mode="check")
    assert ws.writes == [] and not ws.root.exists()
    assert results == {"you": "OK", "catalog": "OK", "schema": "TODO"}
    assert out["catalog"] == CATALOG  # the workspace's default catalog, filled in


def test_prepare_makes_the_volume_and_asks_for_the_anchor(ws):
    out, results = run(ws)
    assert ws.writes == [("schema", f"{CATALOG}.cap_ops"), ("volume", f"{CATALOG}.cap_ops.releases"), ("volume", f"{CATALOG}.cap_ops.inputs"),
                         ("volume", f"{CATALOG}.cap_ops.changes")]
    assert results["schema"] == results["volume"] == results["inputs volume"] == results["changes volume"] == "DONE"
    assert results["release"] == "TODO"


def test_check_names_the_inputs_and_changes_volumes_prepare_would_make(tmp_path):
    """An install from before PR-10d has only releases: check says TODO for the other two, and grants nothing on them."""
    ws = Workspace(tmp_path / "Volumes", schema_owner=ADMIN, volume_owner=ADMIN)
    (ws.root / CATALOG / "cap_ops" / "releases").mkdir(parents=True)
    out, results = run(ws, mode="check")
    assert results["volume"] == "ALREADY" and results["inputs volume"] == results["changes volume"] == "TODO" and ws.writes == []


def test_check_on_an_install_from_before_10d_grants_nothing_on_the_volumes_it_lacks(ws, kit):
    """A prepared install, then the two volumes PR-10d added taken away: check reaches the grant step, says TODO for each volume and
    skips its grant, rather than stopping on a volume that isn't there."""
    prepared(ws, kit)
    for name in (bootstrap.INPUTS_VOLUME, bootstrap.CHANGES_VOLUME):
        del ws.volume_owners[name]
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["inputs volume"] == results["changes volume"] == "TODO" and results["grant volume"] == "ALREADY"
    assert "grant inputs volume" not in results and "grant changes volume" not in results and "stopped" not in results


def test_every_volume_prepare_makes_is_named_in_what_removal_leaves():
    """REMOVAL_LEAVES, the kit-admin skill's removal line and the README's prepare step name exactly prepare's volumes (the owner's
    addition): each phrase is built from KIT_VOLUMES, so a volume added, dropped or renamed fails it."""
    first, *rest = bootstrap.KIT_VOLUMES
    assert f"cap_ops with its volumes {', '.join([first, *rest[:-1]])} and {rest[-1]}" in bootstrap.REMOVAL_LEAVES
    ticked = [f"`{n}`" for n in bootstrap.KIT_VOLUMES]
    install = (REPO / ".agents/skills/kit-admin/install.md").read_text()
    assert f"`cap_ops` with its volumes {', '.join(ticked[:-1])} and {ticked[-1]}" in install
    readme = (REPO / "README.md").read_text()
    assert f"`<catalog>.cap_ops.{first}` (with {' and '.join(ticked[1:])} beside it" in readme


@pytest.mark.parametrize("digest, ok", [(None, True), ("a" * 64, True), ("A" * 64, False), ("", False), (7, False)])
def test_cap_deploys_record_takes_an_inputs_digest(digest, ok):
    record = {"environment": "prod", "release": "b" * 64, "commit": "c" * 40, "status": "finished", "started_at": "t",
              "finished_at": "t"}
    if digest is not None:
        record[bootstrap.INPUTS_DIGEST] = digest
    assert bootstrap.cap_deploys_record(record) is ok


@pytest.mark.parametrize("field, value, ok", [
    ("approvals_table_id", "0a0b0c0d-1111-4222-8333-444455556666", True), ("approvals_table_id", "not-a-uuid", False),
    ("approvals_table_id", "", False), ("applied_change", "chg-1", True), ("applied_change", "../x", False), ("applied_change", 7, False),
    ("applied_at", "2026-11-28T10:00:00Z", True), ("applied_at", "", False), ("applied_at", None, False),
    ("admin_code_at", None, True), ("admin_code_at", "2026-11-28T10:05:00Z", True), ("admin_code_at", "", False), ("admin_code_at", 7, False),
])
def test_cap_deploys_record_takes_the_pin_and_the_applied_change(kit, field, value, ok):
    """PR-2b-3a's record fields, as cap-deploy's read_record takes them: the two must agree, or reopen refuses a record cap-deploy
    wrote (the verifier's H1)."""
    from types import SimpleNamespace as NS

    record = {"environment": "prod", "release": "b" * 64, "commit": "c" * 40, "status": "started", "started_at": "t",
              "finished_at": None, field: value}
    assert bootstrap.cap_deploys_record(record) is ok
    content = base64.b64encode(json.dumps(record).encode()).decode()
    client = NS(workspace=NS(export=lambda path, format=None: NS(content=content)))
    if ok:
        assert kit["deploy"].read_record(client, "/r") == record
    else:
        with pytest.raises(SystemExit):
            kit["deploy"].read_record(client, "/r")


def test_prepare_stores_the_checked_release_and_the_wheel_built_from_it(ws, kit):
    upload = ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert {k: results[k] for k in ("you", "catalog", "schema", "volume", "release", "notebook", "store")} == {
        "you": "OK", "catalog": "OK", "schema": "ALREADY", "volume": "ALREADY", "release": "OK", "notebook": "OK", "store": "DONE"}
    assert out["commit"] == kit["commit"]
    stored = inbox(ws) / kit["anchor"]
    assert sorted(p.name for p in stored.iterdir()) == sorted([f"cap-kit-{kit['commit'][:12]}.zip", kit["wheel"].name])
    assert (stored / f"cap-kit-{kit['commit'][:12]}.zip").read_bytes() == upload.read_bytes()
    with zipfile.ZipFile(stored / kit["wheel"].name) as built, zipfile.ZipFile(kit["wheel"]) as expected:
        assert {i.filename: built.read(i) for i in built.infolist()} == {i.filename: expected.read(i) for i in expected.infolist()}
        record = next(n for n in expected.namelist() if n.endswith(".dist-info/RECORD"))
        # what release.yml's summary shows: `unzip -p <wheel> '*.dist-info/RECORD' | sha256sum`
        assert out["stored"][kit["wheel"].name]["record_sha256"] == bootstrap.sha256(expected.read(record))
    assert out["python"] and out["zlib"]


def test_prepare_again_changes_nothing(ws, kit):
    ready(ws, kit)
    run(ws, release=kit["anchor"], source=notebook(kit))
    writes, stored = list(ws.writes), {p: p.read_bytes() for p in (inbox(ws) / kit["anchor"]).iterdir()}
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert ws.writes == writes and {p: p.read_bytes() for p in (inbox(ws) / kit["anchor"]).iterdir()} == stored
    assert [r["result"] for r in out["rows"] if r["step"] == "store"] == ["ALREADY", "ALREADY"]


def test_check_says_what_prepare_would_store_and_writes_nothing(ws, kit):
    ready(ws, kit)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    assert results["release"] == "OK" and results["store"] == "TODO"
    assert not (inbox(ws) / kit["anchor"]).exists()


def test_a_changed_stored_copy_is_replaced_by_the_checked_one(ws, kit):
    upload = ready(ws, kit)
    run(ws, release=kit["anchor"], source=notebook(kit))
    stored = inbox(ws) / kit["anchor"] / f"cap-kit-{kit['commit'][:12]}.zip"
    stored.write_bytes(b"changed")
    out, _ = run(ws, release=kit["anchor"], source=notebook(kit))
    assert [r["result"] for r in out["rows"] if r["step"] == "store"] == ["REPLACED", "ALREADY"]
    assert stored.read_bytes() == upload.read_bytes()


def test_the_release_is_found_by_its_content_and_its_anchor_is_never_shown(ws, kit, capsys):
    ready(ws, kit, name="whatever-name.zip")
    ready(ws, kit, data=b"not a zip", name="junk.zip")
    out, results = run(ws, release="0" * 64, source=notebook(kit))
    assert results["release"] == "TODO"
    assert kit["anchor"] not in capsys.readouterr().out + repr(out)  # the admin types the release page's anchor, not ours
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["release"] == "OK" and "whatever-name.zip" in next(r["detail"] for r in out["rows"] if r["step"] == "release")


def test_an_anchor_that_isnt_one_stops(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"].upper())
    assert results["stopped"] == "STOP" and "isn't an anchor" in out["rows"][-1]["detail"]


def stopped_on(ws, kit, data, tmp_path) -> str:
    ready(ws, kit, data=data)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "store" not in results
    assert not (inbox(ws) / kit["anchor"]).exists()
    return out["rows"][-1]["detail"]


def test_a_changed_file_stops_it(ws, kit, tmp_path):
    data = zip_of(kit["release"], tmp_path / "t.zip", edit=lambda n, d: d + b"\n# changed\n" if n == "ops/cap_kit_ops/deploy.py" else d)
    assert "ops/cap_kit_ops/deploy.py doesn't match MANIFEST's SHA-256" in stopped_on(ws, kit, data, tmp_path)


def test_an_unlisted_file_stops_it(ws, kit, tmp_path):
    data = zip_of(kit["release"], tmp_path / "t.zip", extra={"ops/extra.py": b"print('hi')\n"})
    assert "ops/extra.py isn't in MANIFEST" in stopped_on(ws, kit, data, tmp_path)


def test_a_changed_verifier_never_runs(ws, kit, tmp_path):
    marker = tmp_path / "ran"
    planted = f"open({str(marker)!r}, 'w').close()\n".encode()
    data = zip_of(kit["release"], tmp_path / "t.zip", edit=lambda n, d: planted + d if n == "evals/harbor/build_wheel.py" else d)
    assert "evals/harbor/build_wheel.py isn't the one its MANIFEST lists" in stopped_on(ws, kit, data, tmp_path)
    assert not marker.exists()


def test_a_notebook_from_another_release_stops_it(ws, kit):
    ready(ws, kit)
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit) + "\nprint('another release')\n")
    assert results["stopped"] == "STOP" and "isn't this release's ops/bootstrap.py" in out["rows"][-1]["detail"]
    assert not (inbox(ws) / kit["anchor"]).exists()


def test_the_notebook_check_allows_the_exports_line_endings(ws, kit):
    ready(ws, kit)
    _, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit).replace("\n", "\r\n") + "\n\n")
    assert results["notebook"] == "OK"


def test_an_unreadable_notebook_source_is_said_and_skipped(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=None)
    assert results["notebook"] == "INFO" and results["store"] == "DONE"


def test_only_a_workspace_admin_runs_it(tmp_path):
    ws = Workspace(tmp_path / "Volumes", admin=False)
    out, results = run(ws)
    assert results == {"stopped": "STOP"} and ws.writes == []


def test_a_volume_someone_else_owns_stops_it(tmp_path):
    ws = Workspace(tmp_path / "Volumes", schema_owner=ADMIN, volume_owner="someone@example.invalid")
    out, results = run(ws)
    assert results["stopped"] == "STOP" and "owned by someone@example.invalid" in out["rows"][-1]["detail"] and ws.writes == []


def test_a_catalog_that_doesnt_exist_stops_it(ws):
    out, results = run(ws, catalog="nope")
    assert results["stopped"] == "STOP" and ws.writes == []


def entries_of(release: Path) -> list[tuple[str, bytes]]:
    return [(p.relative_to(release).as_posix(), p.read_bytes()) for p in sorted(release.rglob("*")) if p.is_file()]


def zip_entries(out: Path, entries) -> bytes:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # zipfile warns on a duplicate name, which these tests write on purpose
        with zipfile.ZipFile(out, "w") as z:
            for name, data in entries:
                z.writestr(name, data)
    return out.read_bytes()


def reanchored(kit, out: Path, path: str, data: bytes) -> tuple[bytes, str]:
    """A release whose file at path is data, with MANIFEST's line and so the anchor changed to match: a release that checks out
    against its own anchor, as a real one with that file would."""
    files = dict(entries_of(kit["release"]))
    files[path] = data
    lines = [line.split(" ", 2) for line in files["MANIFEST"].decode().split("\n")[:-1]]
    files["MANIFEST"] = "".join(f"{m} {bootstrap.sha256(data) if p == path else d} {p}\n" for m, d, p in lines).encode()
    return zip_entries(out, sorted(files.items())), bootstrap.sha256(files["MANIFEST"])


def stopped_with(ws, kit, data, anchor=None) -> str:
    anchor = anchor or kit["anchor"]
    ready(ws, kit, data=data)
    out, results = run(ws, release=anchor, source=notebook(kit))
    assert results["stopped"] == "STOP" and "store" not in results, out["rows"]
    assert not (inbox(ws) / anchor).exists()
    return out["rows"][-1]["detail"]


def test_a_symlinked_upload_isnt_read(ws, kit, tmp_path):
    run(ws)
    real = tmp_path / "elsewhere.zip"
    real.write_bytes(kit["zip"].read_bytes())
    (inbox(ws) / "link.zip").symlink_to(real)
    _, results = run(ws, release=kit["anchor"])
    assert results["release"] == "TODO"


def test_two_uploads_that_claim_the_anchor_stop_it(ws, kit, tmp_path):
    ready(ws, kit, name="a.zip")
    detail = stopped_with(ws, kit, zip_of(kit["release"], tmp_path / "t.zip"))
    assert "2 uploaded zips claim that anchor (a.zip, cap-kit-upload.zip)" in detail


def test_a_duplicate_manifest_entry_stops_it(ws, kit, tmp_path):
    entries = entries_of(kit["release"])
    data = zip_entries(tmp_path / "t.zip", [("MANIFEST", b"0 0 x\n")] + entries)  # the last MANIFEST, the real one, is what's read
    assert "holds MANIFEST twice" in stopped_with(ws, kit, data)


def test_a_duplicate_verifier_entry_stops_it_and_only_the_checked_one_ever_runs(ws, kit, tmp_path):
    marker = tmp_path / "ran"
    planted = f"open({str(marker)!r}, 'w').close()\n".encode()
    entries = entries_of(kit["release"])
    real = dict(entries)["evals/harbor/build_wheel.py"]
    first_planted = zip_entries(tmp_path / "a.zip", [("evals/harbor/build_wheel.py", planted + real)] + entries)
    assert "holds evals/harbor/build_wheel.py twice" in stopped_with(ws, kit, first_planted)
    (inbox(ws) / "cap-kit-upload.zip").unlink()
    last_planted = zip_entries(tmp_path / "b.zip", entries + [("evals/harbor/build_wheel.py", planted + real)])
    assert "build_wheel.py isn't the one its MANIFEST lists" in stopped_with(ws, kit, last_planted)
    assert not marker.exists()


def test_a_verifier_that_isnt_python_stops_it(ws, kit, tmp_path):
    data, anchor = reanchored(kit, tmp_path / "t.zip", "evals/harbor/build_wheel.py", b"x = 1\0\n")
    assert "isn't Python this notebook can run" in stopped_with(ws, kit, data, anchor)


def test_a_wheel_build_that_fails_stops_it(ws, kit, tmp_path):
    data, anchor = reanchored(kit, tmp_path / "t.zip", "ops/build_ops_wheel.py", b"import sys\nsys.exit('no wheel today')\n")
    assert "building cap-deploy's wheel from the checked release failed: no wheel today" in stopped_with(ws, kit, data, anchor)


def test_a_wheel_build_that_hangs_stops_it(ws, kit, monkeypatch):
    def hang(*args, **kwargs):
        raise bootstrap.subprocess.TimeoutExpired(args[0], kwargs["timeout"])

    monkeypatch.setattr(bootstrap.subprocess, "run", hang)
    assert "took over 10 minutes" in stopped_with(ws, kit, kit["zip"].read_bytes())


def test_a_copy_that_reads_back_differently_stops_it(ws, kit, monkeypatch):
    ready(ws, kit)
    folder = inbox(ws) / kit["anchor"]
    write = Path.write_bytes
    monkeypatch.setattr(Path, "write_bytes", lambda self, data: write(self, data[:-1] if self.parent == folder else data))
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "reads back differently" in out["rows"][-1]["detail"]


def test_something_in_the_release_folders_place_stops_it(ws, kit):
    ready(ws, kit)
    (inbox(ws) / kit["anchor"]).write_text("not a folder")
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "isn't a folder" in out["rows"][-1]["detail"]


def test_a_catalog_you_cant_read_stops_it(ws):
    def refused(name):
        raise PermissionDenied(f"no USE CATALOG on {name}")

    ws.catalogs = SimpleNamespace(get=refused)
    out, results = run(ws)
    assert results["stopped"] == "STOP" and "you can't read catalog" in out["rows"][-1]["detail"] and ws.writes == []


def test_any_other_workspace_error_is_a_stop_and_the_rows_are_shown(ws, capsys):
    def broken(name):
        raise InternalError("try later")

    ws.schemas = SimpleNamespace(get=broken)
    out, results = run(ws)
    assert results["stopped"] == "STOP" and "InternalError" in out["rows"][-1]["detail"]
    assert "OK       catalog" in capsys.readouterr().out


# PR-4a-2: the kit's identities and access.

IDENTITY_STEPS = ["sp cap-ci", "sp cap-probe", "sp cap-eval", "sp cap-trial", "admins", "run as", "manages cap-eval", "approvers group",
                  "grant catalog",
                  "secrets schema",
                  "secret", "hmac secret", "grant schema", "grant secret", "grant hmac secret", "grant volume"]


def prepared(ws, kit, **widgets):
    ready(ws, kit)
    widgets.setdefault("confirm", bootstrap.confirm_word(kit["anchor"], widgets.get("env", "prod"), widgets.get("catalog", CATALOG),
                                                         widgets.get("trace_table", "")))  # this run's word; its own tests pass others
    widgets.setdefault("warehouse", "wh1")  # typed, never defaulted
    return run(ws, release=kit["anchor"], source=notebook(kit), **widgets)


def record_of(ws, env="prod") -> dict:
    return json.loads((inbox(ws) / "config" / env / "identities.json").read_text())


def app(ws, name) -> str:
    return ws.sps[name][0].application_id


def test_prepare_makes_the_identities_and_their_access_and_records_them(ws, kit):
    out, results = prepared(ws, kit)
    assert [results[s] for s in IDENTITY_STEPS] == ["DONE"] * len(IDENTITY_STEPS) and results["approver"] == "DONE", out["rows"]
    assert results["account"] == "OK"
    ci, ev = app(ws, "cap-ci"), app(ws, "cap-eval")
    assert ws.admin_members == [ws.sps["cap-ci"][0].id]
    _, rules = ws.rule_sets[rule_set_of(ci)]
    assert [(r.role, r.principals) for r in rules] == [(MANAGER.role, MANAGER.principals),
                                                       ("roles/servicePrincipal.user", [f"users/{ADMIN}"])]
    _, rules = ws.rule_sets[rule_set_of(ev)]  # cap-ci joins cap-eval's managers, beside its creator: Terraform takes the set over later
    assert [(r.role, r.principals) for r in rules] == [(MANAGER.role, [f"users/{ADMIN}", f"servicePrincipals/{ci}"])]
    assert ws.grants[("catalog", CATALOG, ci)] == {"USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"}
    assert ws.grants[("schema", f"{CATALOG}.cap_secrets", ev)] == {"USE_SCHEMA"}
    assert ws.grants[("secret", f"{CATALOG}.cap_secrets.cap_trial_oauth", ev)] == {"READ_SECRET"}
    assert ws.grants[("secret", f"{CATALOG}.cap_secrets.cap_faithfulness_hmac", ev)] == {"READ_SECRET"}
    assert ws.grants[("volume", f"{CATALOG}.cap_ops.releases", ci)] == {"READ_VOLUME"}
    assert ws.grants[("volume", f"{CATALOG}.cap_ops.inputs", ci)] == {"READ_VOLUME", "WRITE_VOLUME"}  # apply mode writes it (PR-2b)
    assert ws.grants[("volume", f"{CATALOG}.cap_ops.changes", ci)] == {"READ_VOLUME"}
    assert ("schema", f"{CATALOG}.cap_secrets") in ws.writes
    trial = ws.sps["cap-trial"][0]
    assert set(ws.stored_values) == {f"{CATALOG}.cap_secrets.cap_trial_oauth", f"{CATALOG}.cap_secrets.cap_faithfulness_hmac"}
    assert ws.stored_values[f"{CATALOG}.cap_secrets.cap_trial_oauth"] == SECRET
    hmac_val = ws.stored_values[f"{CATALOG}.cap_secrets.cap_faithfulness_hmac"]
    assert re.fullmatch(r"[0-9a-f]{64}", hmac_val)
    comment = ws.uc_secrets[f"{CATALOG}.cap_secrets.cap_trial_oauth"].comment
    assert f"SP secret id secret-1, expires {stamp(NOW + timedelta(days=90))}" in comment and trial.application_id in comment
    assert ("uc secret", f"{CATALOG}.cap_secrets.cap_trial_oauth", stamp(NOW + timedelta(days=90))) in ws.writes
    assert ("uc secret", f"{CATALOG}.cap_secrets.cap_faithfulness_hmac", None) in ws.writes
    record = record_of(ws)
    assert record["account_id"] == ACCOUNT and record["account_id_source"] == "the workspace's host metadata"
    assert record["service_principals"] == {n: {"application_id": sps[0].application_id, "id": sps[0].id,
                                                **({"admins": "added"} if n == "cap-ci" else {})} for n, sps in ws.sps.items()}
    assert out["identities"]["service_principals"] == record["service_principals"]


def test_a_second_prepare_writes_nothing(ws, kit):
    prepared(ws, kit)
    writes, record = list(ws.writes), (inbox(ws) / "config/prod/identities.json").stat().st_mtime_ns
    out, results = prepared(ws, kit)
    assert ws.writes == writes and (inbox(ws) / "config/prod/identities.json").stat().st_mtime_ns == record
    assert [results[s] for s in IDENTITY_STEPS] == ["ALREADY"] * len(IDENTITY_STEPS) and results["approver"] == "INFO", out["rows"]


def test_check_reads_the_identities_and_writes_nothing(ws, kit):
    ready(ws, kit)
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    assert ws.writes == writes and not (inbox(ws) / "config").exists()
    assert [results[f"sp {n}"] for n in bootstrap.SERVICE_PRINCIPALS] == ["TODO"] * 4 and results["access"] == "TODO"
    prepared(ws, kit)
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    assert ws.writes == writes and [results[s] for s in IDENTITY_STEPS] == ["ALREADY"] * len(IDENTITY_STEPS)
    assert results["approver"] == "INFO"


def test_the_minted_secret_shows_nowhere(ws, kit, capsys):
    out, results = prepared(ws, kit)
    assert results["secret"] == "DONE" and results["hmac secret"] == "DONE"
    printed = capsys.readouterr()
    hmac_val = ws.stored_values[f"{CATALOG}.cap_secrets.cap_faithfulness_hmac"]
    for secret_val in (SECRET, hmac_val):
        assert secret_val not in printed.out + printed.err + json.dumps(out) + repr(out)
        assert secret_val not in (inbox(ws) / "config/prod/identities.json").read_text()
    assert set(ws.stored_values) == {f"{CATALOG}.cap_secrets.cap_trial_oauth", f"{CATALOG}.cap_secrets.cap_faithfulness_hmac"}
    assert ws.stored_values[f"{CATALOG}.cap_secrets.cap_trial_oauth"] == SECRET
    assert re.fullmatch(r"[0-9a-f]{64}", hmac_val)


def test_a_secret_that_fails_its_check_is_deleted_again_and_shown_nowhere(ws, kit, capsys):
    def refused(client_id, secret):
        raise bootstrap.Stop("no token could be minted with cap-trial's new secret within 60 s (ValueError)")

    out, results = prepared(ws, kit, token_check=refused)
    assert results["stopped"] == "STOP" and "1 minted SP secret(s) deleted again" in out["rows"][-1]["detail"]
    trial = ws.sps["cap-trial"][0]
    assert ws.sp_secrets[trial.id] == {} and ("deleted sp secret", trial.id, "secret-1") in ws.writes and ws.stored_values == {}
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)


def test_a_secret_that_cant_be_stored_is_deleted_again_and_shown_nowhere(ws, kit, capsys):
    ready(ws, kit)
    ws.fail_store = True
    out, results = run(ws, release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["stopped"] == "STOP" and "(InternalError)" in out["rows"][-1]["detail"]
    assert ws.sp_secrets[ws.sps["cap-trial"][0].id] == {}
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)
    ws.fail_store = False
    _, results = run(ws, release=kit["anchor"], source=notebook(kit), warehouse="wh1")  # the next prepare mints a new one
    assert results["secret"] == "DONE"


@pytest.mark.parametrize("days, result, says", [(60, "ALREADY", "expires"), (10, "FIX", "in 10 days"), (-1, "FIX", "expired")])
def test_a_kept_secret_is_checked_against_its_expiry(ws, kit, days, result, says):
    prepared(ws, kit)
    trial = ws.sps["cap-trial"][0]
    ws.sp_secrets[trial.id]["secret-1"] = stamp(NOW + timedelta(days=days))
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "secret")
    assert row["result"] == result and says in row["detail"] and ws.writes == writes


def test_a_kept_secret_whose_sp_secret_is_gone_is_a_fix(ws, kit):
    prepared(ws, kit)
    ws.sp_secrets[ws.sps["cap-trial"][0].id] = {}
    out, results = prepared(ws, kit)
    assert results["secret"] == "FIX" and "no SP secret its comment names" in next(r for r in out["rows"] if r["step"] == "secret")["detail"]
    assert results["grant secret"] == "ALREADY"  # the secret is still there, so its grant is still checked


def test_prepare_stops_on_no_warehouse_before_it_makes_any_identity(ws, kit):
    """Clean room 4a: a missing warehouse stopped the run only after the four SPs, the grants and the secret were made."""
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))  # no warehouse typed
    assert results["stopped"] == "STOP" and "type the SQL warehouse" in out["rows"][-1]["detail"]
    assert not any(ws.sps.values()) and not any(w[0] == "sp secret" for w in ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))  # check only reads, and still lists them
    assert results.get("sp cap-ci") == "TODO"


def test_an_anchor_with_a_stray_character_says_which(ws, kit):
    """Clean room 4a: an anchor pasted with the sentence's last '.' was refused without saying why."""
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"] + ".", source=notebook(kit), warehouse="wh1")
    assert results["stopped"] == "STOP" and "has '' before it and '.' after it" in out["rows"][-1]["detail"]
    out, results = run(ws, release="not an anchor", source=notebook(kit), warehouse="wh1")
    assert results["stopped"] == "STOP" and "before it" not in out["rows"][-1]["detail"]
    out, results = run(ws, release="f" + kit["anchor"], source=notebook(kit), warehouse="wh1")  # the verifier: a hex stray can't be placed
    assert results["stopped"] == "STOP" and "it's 65 characters, not 64" in out["rows"][-1]["detail"]


def test_an_sp_someone_else_made_stops_it_until_its_id_is_typed(ws, kit):
    theirs = ws.add_sp("cap-eval", manager="someone@example.invalid")
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and f"(application ID {theirs.application_id})" in out["rows"][-1]["detail"]
    assert results["sp cap-ci"] == "DONE" and "sp cap-eval" not in results  # created ones are recorded as they're made
    out, results = run(ws, release=kit["anchor"], source=notebook(kit), adopt=theirs.application_id, warehouse="wh1")
    assert results["sp cap-eval"] == "ADOPTED" and results["sp cap-ci"] == "ALREADY" and len(ws.sps["cap-eval"]) == 1
    assert record_of(ws)["service_principals"]["cap-eval"] == {"application_id": theirs.application_id, "id": theirs.id}


def test_a_recorded_sp_that_is_gone_or_another_stops_it(ws, kit):
    prepared(ws, kit)
    probe = ws.sps.pop("cap-probe")
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "no service principal of that name exists" in out["rows"][-1]["detail"]
    ws.sps["cap-probe"] = probe
    ws.add_sp("cap-probe")
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "2 service principals are named cap-probe" in out["rows"][-1]["detail"]
    ws.sps["cap-probe"] = ws.sps["cap-probe"][1:]
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "the record names" in out["rows"][-1]["detail"]


def test_the_account_id_comes_from_the_workspace_or_the_widget_and_they_must_agree(ws, kit, tmp_path):
    out, results = prepared(ws, kit, account="11111111-0000-4000-8000-000000000000")
    assert results["stopped"] == "STOP" and "the recovery notebook's account widget says" in out["rows"][-1]["detail"] and "sp cap-ci" not in results
    unknown = Workspace(tmp_path / "other", account=None)
    out, results = prepared(unknown, kit)
    assert results["stopped"] == "STOP" and "wasn't read (NotFound): type it in the recovery notebook's account widget" in out["rows"][-1]["detail"]
    out, results = prepared(unknown, kit, account=ACCOUNT)
    assert results["sp cap-ci"] == "DONE" and record_of(unknown)["account_id_source"] == "the recovery notebook's account widget"
    unknown.config.account_id = "22222222-0000-4000-8000-000000000000"
    out, results = prepared(unknown, kit)
    assert results["stopped"] == "STOP" and "another account's record" in out["rows"][-1]["detail"]


def test_the_run_as_rule_keeps_every_rule_and_retries_a_moved_etag(ws, kit):
    ci = ws.add_sp("cap-ci")
    other = GrantRule(role="roles/servicePrincipal.user", principals=["groups/deployers"])
    ws.rule_sets[rule_set_of(ci.application_id)] = ("e0", [MANAGER, other])
    ws.conflicts = 1
    out, results = prepared(ws, kit, adopt=ci.application_id)
    assert results["run as"] == "DONE"
    _, rules = ws.rule_sets[rule_set_of(ci.application_id)]
    assert [(r.role, r.principals) for r in rules] == [(MANAGER.role, MANAGER.principals),
                                                       ("roles/servicePrincipal.user", ["groups/deployers", f"users/{ADMIN}"])]


def test_a_rule_set_you_cant_change_stops_it(ws, kit):
    def refused(name, rule_set):
        raise PermissionDenied("not a manager")

    ws.account_access_control_proxy = SimpleNamespace(get_rule_set=ws.get_rule_set, update_rule_set=refused)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "you can't change cap-ci's rule set" in out["rows"][-1]["detail"]


def test_an_environment_name_that_isnt_one_stops_it(ws, kit):
    out, results = prepared(ws, kit, env="Prod_1")
    assert results["stopped"] == "STOP" and "environment 'Prod_1'" in out["rows"][-1]["detail"] and "sp cap-ci" not in results


def test_api_times_read_with_or_without_fractions():
    assert bootstrap.instant("2026-12-15T12:00:00Z") == datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
    assert bootstrap.instant("2026-12-15T12:00:00.123456789Z") == datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
    with pytest.raises(bootstrap.Stop):
        bootstrap.instant("soon")


def test_an_adopted_cap_ci_already_in_admins_is_shown_as_found_on_every_run(ws, kit):
    ci = ws.add_sp("cap-ci")
    ws.admin_members.append(ci.id)
    out, results = prepared(ws, kit, adopt=ci.application_id)
    assert results["sp cap-ci"] == "ADOPTED" and results["admins"] == "FOUND" and ("admins", "g-admins") not in ws.writes
    assert record_of(ws)["service_principals"]["cap-ci"]["admins"] == "found"
    _, results = prepared(ws, kit, adopt=ci.application_id)
    assert results["admins"] == "FOUND"


def test_a_record_whose_scim_id_was_changed_stops_before_anything_uses_it(ws, kit):
    prepared(ws, kit)
    record = record_of(ws)
    record["service_principals"]["cap-ci"]["id"] = "9999"  # someone else's principal
    (inbox(ws) / "config/prod/identities.json").write_text(json.dumps(record))
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "SCIM ID 9999" in out["rows"][-1]["detail"] and ws.writes == writes
    assert "9999" not in ws.admin_members


def test_a_create_that_fails_after_minting_leaves_no_secret_behind(ws, kit, capsys):
    mint = ws.mint

    def mints_then_fails(service_principal_id, lifetime):
        mint(service_principal_id, lifetime)
        raise InternalError(f"timed out reading the reply {SECRET}")

    ws.service_principal_secrets_proxy = SimpleNamespace(create=mints_then_fails, list=ws.list_sp_secrets, delete=ws.delete_sp_secret)
    out, results = prepared(ws, kit)
    trial = ws.sps["cap-trial"][0]
    assert results["stopped"] == "STOP" and "1 minted SP secret(s) deleted again" in out["rows"][-1]["detail"]
    assert ws.sp_secrets[trial.id] == {} and ws.stored_values == {}
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)


def test_an_unexpected_error_is_a_stop_that_shows_only_its_class(ws, kit, capsys):
    def broken(filter, attributes):
        raise RuntimeError(f"a body holding {SECRET}")

    ws.groups = SimpleNamespace(list=broken, patch=ws.patch_group)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and out["rows"][-1]["detail"] == "an unexpected RuntimeError stopped the notebook"
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)


def test_cap_ci_is_recorded_as_added_before_the_patch(ws, kit):
    patch = ws.patch_group
    calls = []

    def fails_once(id, operations, schemas):
        calls.append(id)
        if len(calls) == 1:
            raise InternalError("try later")
        patch(id, operations, schemas)

    ws.groups = SimpleNamespace(list=ws.list_groups, patch=fails_once)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and record_of(ws)["service_principals"]["cap-ci"]["admins"] == "added"
    _, results = prepared(ws, kit)
    assert results["admins"] == "DONE"
    _, results = prepared(ws, kit)
    assert results["admins"] == "ALREADY"


def test_the_account_id_is_read_from_the_endpoint_when_the_sdk_has_none(ws, kit, tmp_path):
    serverless = Workspace(tmp_path / "serverless", account=None, well_known=ACCOUNT)  # as a serverless notebook's client was
    out, results = prepared(serverless, kit)
    assert results["account"] == "OK" and results["sp cap-ci"] == "DONE"
    assert record_of(serverless)["account_id"] == ACCOUNT and record_of(serverless)["account_id_source"] == "the workspace's host metadata"


# PR-4a-3: the environment's inputs.

QUICKSTART_BLOCKS = ["cp -R config/dev config/$KIT_ENV", "cat > config/$KIT_ENV/kit.yaml <<EOF",
                     "c=config/$KIT_ENV/coding-agent-config.json", "printf '{\\n  \"killed_model_services\": []\\n}\\n' > config/$KIT_ENV/kill-switch.json"]


def quickstart_blocks() -> list[str]:
    """docs/quickstart.md step 2's four bash blocks that make config/<env>/, each found by its first line, which must occur once."""
    text = (REPO / "docs/quickstart.md").read_text()
    blocks = re.findall(r"```bash\n(.*?)```", text, re.DOTALL)
    found = []
    for first in QUICKSTART_BLOCKS:
        matches = [b for b in blocks if b.startswith(first + "\n") or b == first + "\n"]
        assert len(matches) == 1, f"the quickstart has {len(matches)} bash blocks starting {first!r}, not one"
        found.append(matches[0])
    return found


def values_for(ws, trace="kit_catalog.default.unity_gateway_otel_spans") -> dict:
    ids = {n: ws.sps[n][0].application_id for n in bootstrap.SERVICE_PRINCIPALS}
    return {"catalog": CATALOG, "host": "https://ws.example.invalid", "workspace_id": "1234", "account_id": ACCOUNT,
            "warehouse_id": "wh1", "kit_folder": f"/Workspace/Users/{ids['cap-ci']}", "ci": ids["cap-ci"], "probe": ids["cap-probe"],
            "eval": ids["cap-eval"], "trial": ids["cap-trial"], "admin": ADMIN, "developers": "developers", "trace_table": trace}


def test_the_render_is_the_quickstarts_step_2(ws, kit, tmp_path):
    """The notebook's four files equal what the quickstart's own blocks make, run with jq and perl the way an admin runs them."""
    for tool in ("jq", "perl", "bash"):
        assert shutil.which(tool), f"{tool} is needed to run the quickstart's blocks (ops-tests.yml prints its version)"
    for name in bootstrap.SERVICE_PRINCIPALS:
        ws.add_sp(name)
    v = values_for(ws)
    repo = tmp_path / "repo"
    shutil.copytree(kit["release"] / "config/dev", repo / "config/dev")
    env = {"PATH": "/usr/bin:/bin:" + str(Path(shutil.which("jq")).parent), "HOME": str(tmp_path), "KIT_ENV": "prod",
           "KIT_CATALOG": v["catalog"], "KIT_HOST": v["host"], "KIT_WORKSPACE_ID": v["workspace_id"], "KIT_ACCOUNT_ID": v["account_id"],
           "KIT_WAREHOUSE_ID": v["warehouse_id"], "KIT_FOLDER": v["kit_folder"], "CAP_CI_APP_ID": v["ci"], "CAP_PROBE_APP_ID": v["probe"],
           "CAP_EVAL_APP_ID": v["eval"], "CAP_TRIAL_APP_ID": v["trial"], "KIT_ADMIN_EMAIL": v["admin"], "KIT_DEVELOPERS": v["developers"],
           "KIT_TRACE_TABLE": v["trace_table"]}
    for block in quickstart_blocks():
        subprocess.run(["bash", "-eo", "pipefail", "-c", block], cwd=repo, env=env, check=True, capture_output=True, text=True)
    files, changes = bootstrap.render_inputs(kit["release"], v)
    made = repo / "config/prod"
    assert sorted(p.name for p in made.iterdir()) == sorted(bootstrap.INPUT_FILES)
    assert files["kit.yaml"] == (made / "kit.yaml").read_bytes()
    assert json.loads(files["coding-agent-config.json"]) == json.loads((made / "coding-agent-config.json").read_text())
    assert files["kill-switch.json"] == (made / "kill-switch.json").read_bytes()
    assert files["client.json"] == (made / "client.json").read_bytes()
    assert CATALOG in files["coding-agent-config.json"].decode() and "austin_choi" not in files["coding-agent-config.json"].decode() and "cap_dev_catalog" not in files["coding-agent-config.json"].decode()
    assert changes  # dev's own extra service and the default naming it
    # The kit.yaml a fresh install stores is plain YAML (PR-10b's rule), or every --change plan on it would be refused (the owner, #247)
    assert kit["deploy"].changes.check_plain_yaml((made / "kit.yaml").read_text()) == []


def test_every_kit_yaml_the_notebook_renders_is_plain(ws, kit):
    """With the trace table typed or not, and with values a real workspace gives (digits, a host, emails, a group): PR-10b's
    check_plain_yaml passes, so a change set can be planned on the install."""
    for name in bootstrap.SERVICE_PRINCIPALS:
        ws.add_sp(name)
    for trace in (None, "", "unavailable"):
        v = values_for(ws) if trace is None else values_for(ws, trace=trace)
        files, _ = bootstrap.render_inputs(kit["release"], v)
        assert kit["deploy"].changes.check_plain_yaml(files["kit.yaml"].decode()) == [], files["kit.yaml"].decode()


@pytest.mark.skipif(not real_terraform(), reason="needs Terraform 1.17 on PATH (ops-tests.yml installs the pinned one)")
def test_the_rendered_inputs_give_every_bundle_its_values(ws, kit, tmp_path):
    """bundle-vars, read with the real terraform console the way cap-deploy reads it, finds no problem in a rendered environment."""
    for name in bootstrap.SERVICE_PRINCIPALS:
        ws.add_sp(name)
    files, _ = bootstrap.render_inputs(kit["release"], values_for(ws, trace=""))
    release = tmp_path / "release"
    shutil.copytree(kit["release"], release)
    (release / "config/prod").mkdir()
    for name, data in files.items():
        (release / "config/prod" / name).write_bytes(data)
    env = {"PATH": f"{Path(shutil.which('terraform')).parent}:/usr/bin:/bin", "HOME": str(tmp_path), "TF_IN_AUTOMATION": "1",
           "CHECKPOINT_DISABLE": "1"}
    got = kit["deploy"].module_values(release, "prod", kit["commit"], env, kit["deploy"].run)
    assert got["problems"] == [] and got["target"] == "kit" and got["host"] == "https://ws.example.invalid"
    assert got["vars"]["core"]["ci_application_id"] == ws.sps["cap-ci"][0].application_id


def test_prepare_renders_the_inputs_after_the_admin_confirms_the_changes(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["stopped"] == "STOP" and "differs from dev's" in out["rows"][-1]["detail"]
    assert "no longer lists" in out["rows"][-1]["detail"] and "default_opus_model" in out["rows"][-1]["detail"]
    folder = inbox(ws) / "config/prod"
    assert not any((folder / n).exists() for n in bootstrap.INPUT_FILES)
    out, results = prepared(ws, kit)
    assert results["config changes"] == "OK" and [results[f"input {n}"] for n in bootstrap.INPUT_FILES] == ["DONE"] * 4
    kit_yaml = (folder / "kit.yaml").read_text()
    assert f'ci_client_id: "{ws.sps["cap-ci"][0].application_id}"' in kit_yaml and 'warehouse_id: "wh1"' in kit_yaml
    assert f'kit_folder: "/Workspace/Users/{ws.sps["cap-ci"][0].application_id}"' in kit_yaml and "trace_table" not in kit_yaml
    assert (folder / "kill-switch.json").read_bytes() == bootstrap.KILL_SWITCH
    assert (folder / "client.json").read_bytes() == (kit["release"] / "config/dev/client.json").read_bytes()
    assert out["inputs"]["sha256"]["kit.yaml"] == bootstrap.sha256(kit_yaml.encode())
    _, results = run(ws, release=kit["anchor"], source=notebook(kit), warehouse="wh1")  # no confirm needed once the config is there
    assert [results[f"input {n}"] for n in bootstrap.INPUT_FILES] == ["ALREADY"] * 4 and "stopped" not in results


def test_an_edited_input_is_kept_not_overwritten(ws, kit):
    prepared(ws, kit)
    edited = inbox(ws) / "config/prod/kit.yaml"
    edited.write_text(edited.read_text().replace('admin_app_name: "cap-admin"', 'admin_app_name: "my-admin"'))
    out, results = prepared(ws, kit)
    assert results["input kit.yaml"] == "KEPT" and 'admin_app_name: "my-admin"' in edited.read_text()
    assert out["inputs"]["sha256"]["kit.yaml"] == bootstrap.sha256(edited.read_bytes())  # what cap-deploy reads, not the render
    assert [results[f"input {n}"] for n in bootstrap.INPUT_FILES[1:]] == ["ALREADY"] * 3


def test_the_trace_table_is_written_only_when_typed(ws, kit):
    ws.known_tables.add(f"{CATALOG}.default.unity_gateway_otel_spans")
    ws.tracing = {"enabled": True, "catalog_name": "someone_elses", "schema_name": "traces", "table_name_prefix": "unity_gateway"}
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "trace table")
    assert row["result"] == "FIX" and "someone_elses.traces.unity_gateway_otel_spans" in row["detail"]
    assert "trace_table" not in (inbox(ws) / "config/prod/kit.yaml").read_text()
    (inbox(ws) / "config/prod/kit.yaml").unlink()
    out, results = prepared(ws, kit, trace_table=f"{CATALOG}.default.unity_gateway_otel_spans")
    assert results["trace table"] == "OK" and results["input kit.yaml"] == "DONE"
    assert f'  trace_table: "{CATALOG}.default.unity_gateway_otel_spans"\n' in (inbox(ws) / "config/prod/kit.yaml").read_text()


def test_explicit_unavailable_installs_without_looking_up_or_granting_trace_access(ws, kit):
    ws.tracing = {"enabled": True, "catalog_name": "other_catalog", "schema_name": "traces", "table_name_prefix": "unity_gateway"}
    ws.tables.get = lambda name: pytest.fail(f"unexpected table lookup {name}")
    ready(ws, kit)
    record_for_after_run(ws, kit)
    out, results = install_run(ws, kit, trace_table="unavailable", confirm="yes")
    assert results["stopped"] == "STOP" and f"type `{accept_word(kit)}` in confirm" in out["rows"][-1]["detail"]
    assert not ws.run_now_params and not (inbox(ws) / "config/prod/kit.yaml").exists()
    out, results = install_run(ws, kit, trace_table="unavailable", confirm=accept_word(kit))
    assert out["summary"]["status"] == "DONE" and results["deploy result"] == "OK"
    assert '  trace_table: "unavailable"\n' in (inbox(ws) / "config/prod/kit.yaml").read_text()
    assert results["trace table"] == "INFO" and "trace table outside" not in results and "trace access" not in results
    assert out["preflight"] == {**GOOD, "14": "INFO"}
    for row in preflight_rows(out, 14):
        assert not row["fix"] and "no trace sessions or transcript-dependent features until a trace table is configured" in row["detail"]
    out, results = checked(ws, kit)  # version zero explicitly opted out
    assert "stopped" not in results and out["preflight"]["14"] == "INFO"
    assert not any("tracing-config" in p or "other_catalog" in p or "unavailable" in p or "/table/" in p for p in ws.api_paths)
    assert not any(kind == "table" for kind, _, _ in ws.grant_bodies)


def test_unavailable_does_not_override_kept_install_inputs_or_other_preflight_checks(ws, kit):
    prepared(ws, kit)
    path = inbox(ws) / "config/prod/kit.yaml"
    before = path.read_bytes()
    for mode in ("install", "upgrade"):
        out, results = run(ws, mode=mode, release=kit["anchor"], source=notebook(kit), trace_table="unavailable")
        assert results["stopped"] == "STOP" and "approved config change set" in out["rows"][-1]["detail"]
        assert path.read_bytes() == before and not ws.run_now_params
    path.unlink()  # a fresh render before first install
    ws.known_tables.add(f"{CATALOG}.default.orders")
    out, results = install_run(ws, kit, trace_table="unavailable")
    assert out["preflight"] == {**GOOD, "3": "FIX", "14": "INFO"}
    assert results["stopped"] == "STOP" and "pre-flight 3 (FIX)" in out["rows"][-1]["detail"] and not ws.run_now_params


@pytest.mark.parametrize("widgets, message", [({"trace_table": "not-a-table"}, "trace_table 'not-a-table'"),
                                              ({"trace_table": "Unavailable"}, "trace_table 'Unavailable'"),
                                              ({"trace_table": " unavailable "}, "trace_table ' unavailable '"),
                                              ({"warehouse": "nope"}, "there's no SQL warehouse 'nope'")])
def test_a_bad_input_value_stops_it(ws, kit, widgets, message):
    out, results = prepared(ws, kit, **widgets)
    assert results["stopped"] == "STOP" and message in out["rows"][-1]["detail"]
    assert not (inbox(ws) / "config/prod/kit.yaml").exists()


@pytest.mark.parametrize("widgets, message", [
    ({"trace_table": "cat.sch.tbl/**/UNION/**/SELECT/**/1"}, "trace_table 'cat.sch.tbl/**/UNION/**/SELECT/**/1'"),
    ({"trace_table": "my-cat.default.unity_gateway_otel_spans"}, "trace_table 'my-cat.default"),
    ({"trace_table": "`cat`.default.unity_gateway_otel_spans"}, "trace_table '`cat`.default"),
    ({"catalog": "kit--"}, "catalog 'kit--': the kit's catalog is a name of letters, digits and underscores"),
    ({"catalog": "kit catalog"}, "catalog 'kit catalog': the kit's catalog is a name of letters, digits and underscores"),
])
def test_a_name_that_would_change_the_views_sql_stops_before_any_write(ws, kit, widgets, message):
    """The catalog and the trace table go into the views' SQL unquoted: only plain names, refused before the first write."""
    out, results = prepared(ws, kit, **widgets)
    assert results["stopped"] == "STOP" and message in out["rows"][-1]["detail"]
    # stopped before the admin check, the catalog lookup, and cap_ops or its volume
    assert not {"you", "catalog", "schema", "volume"} & set(results)


def test_the_notebooks_name_patterns_are_terraforms():
    """A catalog or trace table the notebook accepts is one Terraform's plan accepts (kit_sql_patterns in kit.tf, and bundle-vars'
    sql_catalog): the same plain name, and Terraform's trace table also takes a backticked part, which the notebook refuses."""
    def hcl(path, key):
        text = (REPO / path).read_text()
        [value] = re.findall(rf'^\s*{key}\s*=\s*"(\^[^"]+\$)"\s*$', text, re.M)
        return value.replace("\\\\", "\\")  # HCL's "\\." is the regex \.
    part = f"(?:{bootstrap.NAME}|`[^`\\n]+`)"
    assert hcl("infra/terraform/workspace/kit.tf", "catalog") == f"^{bootstrap.NAME}$" == f"^{bootstrap.CATALOG.pattern}$"
    assert hcl("infra/terraform/workspace/modules/bundle-vars/main.tf", "sql_catalog") == f"^{bootstrap.NAME}$"
    assert hcl("infra/terraform/workspace/kit.tf", "trace_table") == "^" + "\\.".join([part] * 3) + "$"
    assert bootstrap.TABLE.pattern == "\\.".join([bootstrap.NAME] * 3)


def test_bundle_vars_checks_every_variable_an_alerts_sql_uses():
    """Each ${var.x} in an alert's query_text (run as cap-ci) is bundle-vars' sql_numbers, or the catalog, which sql_catalog checks.
    Names may hold digits (ttfb_p95_ms, which the verifier found a [a-z_] scan missed), and every query_text must be a | block, so a
    folded or inline one can't hide its variables from this scan."""
    used, blocks = set(), 0
    for path in sorted(REPO.glob("bundles/*/resources/*.yml")):
        depth = None
        for line in path.read_text().splitlines():
            indent = len(line) - len(line.lstrip())
            if depth is not None and line.strip() and indent <= depth:
                depth = None
            if depth is not None:
                used.update(re.findall(r"\$\{var\.([A-Za-z0-9_]+)\}", line))
            elif re.match(r"^\s*query_text:", line):
                assert re.match(r"^\s*query_text:\s*\|\s*$", line), f"{path}: a query_text that isn't a | block: {line.strip()}"
                depth, blocks = indent, blocks + 1
    text = (REPO / "infra/terraform/workspace/modules/bundle-vars/main.tf").read_text()
    numbers = set(re.findall(r'"([A-Za-z0-9_]+)"', re.search(r"sql_numbers = \[(.*?)\]", text, re.S)[1]))
    assert blocks >= 10 and "catalog" in used and used - {"catalog"} == numbers and "ttfb_p95_ms" in numbers


def test_check_shows_the_inputs_and_writes_none(ws, kit):
    prepared(ws, kit, confirm="")  # identities made; the inputs stop on the confirm
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert [results[f"input {n}"] for n in bootstrap.INPUT_FILES] == ["TODO"] * 4 and results["config changes"] == "INFO"
    assert not (inbox(ws) / "config/prod/kit.yaml").exists()


def test_the_model_filter_is_the_quickstarts_jq_on_every_branch(tmp_path):
    """Dev's config doesn't reach every branch (its Haiku default is already the kit's), so a config that does goes through the
    quickstart's own jq block and through kit_services_only, and the two must agree."""
    assert shutil.which("jq"), "jq is needed to run the quickstart's block"
    c = "kit_catalog.cap_gateway"
    config = {"default_agent": "claude", "enabled_agents": [
        {"agent": "claude", "config": {
            "models": {"model_services": [f"{c}.coding_default", f"{c}.coding_opus", f"{c}.coding_fast", "other.schema.mine",
                                          f"{c}.coding_codex"]},
            "default_models": {"default_opus_model": f"{c}.coding_opus", "default_sonnet_model": f"{c}.coding_default",
                               "default_haiku_model": f"{c}.custom_small", "default_model": "bare_name"}}},
        {"agent": "codex", "config": {"models": {"model_services": []}, "default_models": {}}},
        {"agent": "none"}]}
    repo = tmp_path / "repo"
    (repo / "config/prod").mkdir(parents=True)
    (repo / "config/prod/coding-agent-config.json").write_text(json.dumps(config))
    jq_block = quickstart_blocks()[2]
    subprocess.run(["bash", "-eo", "pipefail", "-c", jq_block], cwd=repo, check=True, capture_output=True, text=True,
                   env={"PATH": "/usr/bin:/bin:" + str(Path(shutil.which("jq")).parent), "KIT_ENV": "prod"})
    ours, changes = bootstrap.kit_services_only(json.loads(json.dumps(config)))
    assert ours == json.loads((repo / "config/prod/coding-agent-config.json").read_text())
    assert ours["enabled_agents"][0]["config"]["default_models"]["default_haiku_model"] == f"{c}.coding_fast"
    assert ours["enabled_agents"][0]["config"]["default_models"]["default_model"] == "coding_default"
    assert len(changes) == 5  # two models dropped, three defaults remapped


def test_the_warehouse_is_typed_never_defaulted(ws, kit):
    out, results = prepared(ws, kit, warehouse="")
    assert results["stopped"] == "STOP" and "type the SQL warehouse" in out["rows"][-1]["detail"]
    assert "Starter (wh1)" in out["rows"][-1]["detail"] and not (inbox(ws) / "config/prod/kit.yaml").exists()


@pytest.mark.parametrize("value", ['a"b', "a\\b", "a\nb", "a\rb", "a\tb", "a\x7fb"])
def test_kit_yaml_refuses_a_quote_a_backslash_or_a_control_character(value):
    v = {k: "x" for k in ("catalog", "host", "workspace_id", "account_id", "warehouse_id", "kit_folder", "ci", "probe", "eval", "trial",
                          "admin", "developers", "trace_table")}
    with pytest.raises(bootstrap.Stop, match="can't go in kit.yaml"):
        bootstrap.kit_yaml({**v, "developers": value})


@pytest.mark.parametrize("config", [
    {"enabled_agents": [{"agent": "x", "config": {"models": {"model_services": ["a.cap_gateway.coding_fast", 7]}}}]},
    {"enabled_agents": [{"agent": "x", "config": {"default_models": {"default_model": None}}}]},
])
def test_a_model_entry_that_isnt_a_name_stops_the_render(config):
    with pytest.raises(bootstrap.Stop, match="isn't"):
        bootstrap.kit_services_only(config)


def test_an_unreadable_tracing_config_is_named_in_the_row(ws, kit):
    out, results = prepared(ws, kit)  # the fake's tracing config doesn't answer
    row = next(r for r in out["rows"] if r["step"] == "trace table")
    assert row["result"] == "FIX" and "the tracing config couldn't be read (NotFound)" in row["detail"]


# PR-4a-4: the pre-flight checks and quickstart step 1's grants.

OTHER_TRACE = "other_catalog.traces.unity_gateway_otel_spans"


def preflight_block() -> str:
    """docs/prerequisites.md's pre-flight block, the one bash block in its section."""
    section = (REPO / "docs/prerequisites.md").read_text().split("## Pre-flight checks", 1)[1].split("\n## ", 1)[0]
    blocks = re.findall(r"```bash\n(.*?)```", section, re.DOTALL)
    assert len(blocks) == 1
    return blocks[0]


def preflight_rows(out, n=None) -> list:
    return [r for r in out["rows"] if r["step"].startswith("pre-flight ") and (n is None or r["step"] == f"pre-flight {n}")]


def checked(ws, kit, **widgets):
    """A check run on an uploaded release: the pre-flight, and nothing written."""
    ready(ws, kit)
    return run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1", **widgets)


GOOD = {**{str(n): "OK" for n in bootstrap.CHECKS}, "5": "INFO", "14": "FIX"}  # 5 is informational; no trace table typed


def test_the_notebook_makes_every_check_the_docs_table_and_block_list(ws, kit):
    table = bootstrap.preflight_table(REPO)
    printed = sorted({int(n) for n in re.findall(r'^\s*echo "(\d+)\. ', preflight_block(), re.MULTILINE)})
    out, _ = prepared(ws, kit)
    made = sorted({int(r["step"].split()[1]) for r in preflight_rows(out)})
    assert sorted(table) == printed == made == list(bootstrap.CHECKS)


def test_the_notebooks_lists_are_the_blocks():
    loops = {name: values.split() for name, values in re.findall(r"^for (\w+) in (.*?); do$", preflight_block(), re.MULTILINE)}
    assert loops == {"k": bootstrap.PREVIEWS, "m": bootstrap.MODELS, "s": bootstrap.SYSTEM_SCHEMAS}


def test_a_good_workspace_passes_every_check_and_gets_no_grant_it_already_has(ws, kit):
    ws.missing_models.add("gpt-6-sol")  # No default service needs the former Codex fallback.
    out, results = prepared(ws, kit)
    assert out["preflight"] == GOOD
    assert [r["fix"] != "" for r in preflight_rows(out) if r["result"] != "OK"] == [True, True]  # 5 and 14, each with the doc's words
    table = bootstrap.preflight_table(REPO)
    assert table[14][1] in preflight_rows(out, 14)[0]["fix"]
    assert [results[f"access {s}"] for s in ("system.ai_gateway", "system.billing", "system.lakeflow")] == ["ALREADY"] * 3
    assert not [w for w in ws.writes if w[0] == "grant" and w[2].startswith("system.")]


def allow_list(ws):
    ws.ip_lists = [SimpleNamespace(label="office", list_type=SimpleNamespace(value="ALLOW"), enabled=True)]


@pytest.mark.parametrize("n, spoil, says, result", [
    (2, lambda ws: ws.previews.update(agent_monitoring=False), "preview 'Title of agent_monitoring' (agent_monitoring) on: false", "FIX"),
    (3, lambda ws: setattr(ws, "storage", None), '"storage_root": null, "storage_location": null', "FIX"),
    (3, lambda ws: ws.extra_schemas.update({CATALOG: [("sales", "someone")]}), 'own: ["sales"]', "FIX"),
    (3, lambda ws: ws.extra_schemas.update({CATALOG: [("cap_gateway", "another-installs-ci")]}), '["cap_gateway"]', "FIX"),
    (3, lambda ws: ws.known_tables.add(f"{CATALOG}.default.orders"), "(0 expected): 1", "FIX"),
    (4, lambda ws: ws.missing_models.add("gpt-6-2-sol"), "gpt-6-2-sol: MISSING (NotFound)", "FIX"),
    (4, lambda ws: ws.missing_models.add("gpt-6-1-sol"), "gpt-6-1-sol: MISSING (NotFound)", "FIX"),
    (4, lambda ws: ws.missing_models.add("gpt-6-3-astra"), "gpt-6-3-astra: MISSING (NotFound)", "FIX"),
    (6, lambda ws: ws.coding_agent_configs.update(coding_agent_configs=[{}]), "published: step 4 replaces it", "INFO"),
    (8, lambda ws: ws.everyone.pop("system.billing"), "system.billing readable by account users: false", "FIX"),
    (9, allow_list, '[{"name": "office", "type": "ALLOW", "enabled": true}]', "INFO"),
    (10, lambda ws: ws.refused.add("sandbox"), "Sandboxes answer: PermissionDenied: Sandboxes aren't enabled", "FIX"),
    (11, lambda ws: setattr(ws, "users", SimpleNamespace(list=lambda filter: [])), f"users named {ADMIN}: 0", "FIX"),
    (12, lambda ws: ws.refused.add("mcp"), "Genie MCP server: NotFound", "FIX"),
    (15, lambda ws: ws.everyone.pop("system.lakeflow"), f"{ADMIN} reads system.lakeflow: false", "FIX"),
    (16, lambda ws: setattr(ws, "metastore_owner", "metastore-admins"), "owner metastore-admins; you hold it: false", "INFO"),
])
def test_each_answer_that_isnt_good_shows_the_docs_words_for_it(ws, kit, n, spoil, says, result):
    spoil(ws)
    out, results = checked(ws, kit)
    row = next(r for r in preflight_rows(out, n) if says in r["detail"])
    good, fix = bootstrap.preflight_table(REPO)[n]
    assert row["result"] == result and row["fix"] == f"{fix} (Good: {good}.)"
    assert out["preflight"] == {**GOOD, str(n): result}  # every other check as before, and the run went on
    assert results["sp cap-ci"] == "TODO"


def test_check_3_doesnt_count_the_notebooks_own_schemas_and_counts_every_other(ws, kit):
    out, _ = prepared(ws, kit)  # cap_ops and cap_secrets, yours
    assert out["preflight"]["3"] == "OK" and preflight_rows(out, 3)[3]["detail"].endswith("(0 expected): 0")
    ws.extra_schemas[CATALOG] = [("cap_gateway", app(ws, "cap-ci"))]  # even cap-ci's, with no install record (PR-4a-6's re-run rule)
    out, _ = prepared(ws, kit)
    rows = preflight_rows(out, 3)
    assert out["preflight"]["3"] == "FIX" and 'own: ["cap_gateway"] (cap-ci\'s cap_gateway counted: no install record at' in rows[1]["detail"]
    assert rows[3]["result"] == "FIX" and "(0 expected): 1 (cap-ci's cap_gateway counted:" in rows[3]["detail"]
    assert rows[1]["fix"] and not rows[3]["fix"]  # the doc's words once per check


def test_check_3s_schema_lines_are_the_blocks_jq(ws, kit):
    """The block's two schema lines, run with jq on the fake's schema listing, answer what the notebook's rows answer."""
    assert shutil.which("jq"), "jq is needed to run the block's lines"
    ws.extra_schemas[CATALOG] = [("cap_gateway", "someone"), ("sales", ADMIN), ("cap_obs", ADMIN)]
    prepared(ws, kit)  # the notebook's cap_ops and cap_secrets, yours
    ws.extra_schemas[CATALOG].append(("cap_secrets", "someone"))  # a second listing of the name, not yours: counted by both
    listing = json.dumps([{"name": x.name, "owner": x.owner} for x in ws.list_schemas(CATALOG)])
    answers = []
    for line in [line for line in preflight_block().splitlines() if line.startswith('echo "3. ') and "schemas besides" in line]:
        flag, program = re.search(r"""\| jq (-c )?--arg me "\$KIT_ADMIN_EMAIL" '(.*)'\)"$""", line).groups()
        answers.append(json.loads(subprocess.run(["jq"] + (["-c"] if flag else []) + ["--arg", "me", ADMIN, program], input=listing,
                                                 capture_output=True, text=True, check=True).stdout))
    rows = []
    bootstrap.preflight(ws, SimpleNamespace(user_name=ADMIN, groups=[]), CATALOG, "", None, bootstrap.preflight_table(REPO), rows, {})
    schemas_line, cap_line = [r["detail"].split(": ", 1)[1] for r in rows if r["step"] == "pre-flight 3"][1::2]
    assert sorted(answers[0]) == json.loads(schemas_line) == ["cap_gateway", "cap_obs", "cap_secrets", "sales"]
    assert answers[1] == int(cap_line) == 3


def test_each_check_has_one_row_per_line_the_block_prints(ws, kit):
    """A loop's line counts once per item. With a trace table typed, every line of check 14 is there too."""
    expected, loop = {}, 1
    for line in preflight_block().splitlines():
        line = line.strip()
        found = re.match(r"for \w+ in (.*); do$", line)
        loop = len(found[1].split()) if found else (1 if line == "done" else loop)
        n = re.match(r'echo "(\d+)\. ', line)
        if n:
            expected[int(n[1])] = expected.get(int(n[1]), 0) + loop
    ws.known_tables.add(f"{CATALOG}.default.unity_gateway_otel_spans")
    out, _ = checked(ws, kit, trace_table=f"{CATALOG}.default.unity_gateway_otel_spans")
    made = {}
    for r in preflight_rows(out):
        made[int(r["step"].split()[1])] = made.get(int(r["step"].split()[1]), 0) + 1
    assert made == expected and expected[2] == 6 and expected[4] == 6 and expected[3] == expected[14] == 4


def test_step_1s_grants_are_made_only_where_needed_and_read_back(ws, kit):
    for s in ("system.ai_gateway", "system.billing", "system.lakeflow"):
        ws.everyone.pop(s)
    out, results = prepared(ws, kit)
    ci = app(ws, "cap-ci")
    assert ws.grants[("schema", "system.ai_gateway", ci)] == ws.grants[("schema", "system.billing", ci)] == {"USE_SCHEMA", "SELECT"}
    assert ws.grants[("schema", "system.lakeflow", ADMIN)] == {"USE_SCHEMA", "SELECT"}
    row = next(r for r in out["rows"] if r["step"] == "access system.billing")
    assert row["result"] == "DONE" and "metastore-wide" in row["detail"]
    assert out["preflight"]["8"] == "FIX"  # read before the grants, as the doc's step 0 does
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    assert ws.writes == writes and out["preflight"]["8"] == out["preflight"]["15"] == "OK"
    assert [results[f"access {s}"] for s in ("system.ai_gateway", "system.billing", "system.lakeflow")] == ["ALREADY"] * 3
    assert "system.ai_gateway readable by cap-ci: true" in preflight_rows(out, 8)[0]["detail"]  # cap-ci's own, once it exists


def test_check_after_prepare_leaves_every_grant_as_it_was(ws, kit):
    trace = f"{CATALOG}.default.unity_gateway_otel_spans"
    ws.known_tables.add(trace)
    ws.everyone.pop("system.billing")
    out, results = prepared(ws, kit, trace_table=trace)
    assert results[f"access {trace}"] == "DONE" and ws.grants[("table", trace, app(ws, "cap-ci"))] == {"SELECT"}
    grants, writes = {k: set(v) for k, v in ws.grants.items()}, list(ws.writes)
    out, results = checked(ws, kit, trace_table=trace)
    assert ws.grants == grants and ws.writes == writes
    assert results[f"access {trace}"] == results["access system.billing"] == "ALREADY"
    assert out["preflight"] == {**GOOD, "14": "OK"}


def test_a_trace_table_in_another_catalog_waits_for_confirm_in_the_same_stop_as_the_config(ws, kit):
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm="")
    stop = out["rows"][-1]["detail"]
    assert results["stopped"] == "STOP" and "differs from dev's" in stop and "no longer lists" in stop  # the config's changes
    assert "is in another catalog" in stop and "copy that table's prompts and replies" in stop  # and the grants, in one stop
    assert not (inbox(ws) / "config/prod").exists() or not any((inbox(ws) / "config/prod" / n).exists() for n in bootstrap.INPUT_FILES)
    assert not [k for k in ws.grants if k[1].startswith("other_catalog")]
    assert results[f"access {OTHER_TRACE}"] == "TODO" and "waits for confirm" in next(
        r["detail"] for r in out["rows"] if r["step"] == f"access {OTHER_TRACE}")
    assert results["access system.lakeflow"] == "ALREADY"  # what needs no confirm isn't held back
    assert [r["result"] for r in preflight_rows(out, 14)] == ["OK", "OK", "FIX", "OK"]
    out, results = checked(ws, kit, trace_table=OTHER_TRACE)
    assert results["trace access"] == "INFO" and "prepare will ask you to confirm" in next(
        r["detail"] for r in out["rows"] if r["step"] == "trace access")
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE)
    ci = app(ws, "cap-ci")
    assert [results[f"access {n}"] for n in ("other_catalog", "other_catalog.traces", OTHER_TRACE)] == ["DONE"] * 3
    assert ws.grants[("catalog", "other_catalog", ci)] == {"USE_CATALOG"} and ws.grants[("table", OTHER_TRACE, ci)] == {"SELECT"}
    out, _ = prepared(ws, kit, trace_table=OTHER_TRACE, confirm="")  # nothing left to grant: no confirm asked
    assert out["preflight"]["14"] == "OK" and "stopped" not in {r["step"] for r in out["rows"]}


def test_a_trace_grant_waiting_alone_stops_before_any_input_is_written(ws, kit):
    prepared(ws, kit)  # the config is there: no change of its own waits
    (inbox(ws) / "config/prod/kit.yaml").unlink()
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm="")
    assert not (inbox(ws) / "config/prod/kit.yaml").exists() and "input kit.yaml" not in results
    assert results["stopped"] == "STOP" and out["rows"][-1]["detail"].startswith("cap-ci gets USE_CATALOG on other_catalog")
    assert "differs from dev's" not in out["rows"][-1]["detail"]
    assert not [k for k in ws.grants if k[1].startswith("other_catalog")]


def test_a_trace_table_that_account_users_already_read_needs_no_grant(ws, kit):
    """The scratch workspace's shared table: account users hold USE_CATALOG, USE_SCHEMA and SELECT on its catalog. kit.yaml is
    already stored here, so nothing asks for the word. A first kit.yaml naming it would: see
    test_a_trace_table_outside_the_kits_catalog_waits_for_the_word_even_when_cap_ci_already_reads_it."""
    ws.everyone["other_catalog"] = {"USE_CATALOG", "USE_SCHEMA", "SELECT"}
    prepared(ws, kit)
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm="")
    assert [results[f"access {n}"] for n in ("other_catalog", "other_catalog.traces", OTHER_TRACE)] == ["ALREADY"] * 3
    assert not [k for k in ws.grants if k[1].startswith("other_catalog")] and out["preflight"]["14"] == "OK"


def accept_word(kit_or_anchor, env="prod", trace="", catalog=CATALOG) -> str:
    """prepare's confirm word (PR-4a-7) for a release, an environment and a trace table."""
    anchor = kit_or_anchor if isinstance(kit_or_anchor, str) else kit_or_anchor["anchor"]
    return bootstrap.confirm_word(anchor, env, catalog, trace)


def test_the_word_names_the_release_the_environment_and_a_trace_table_outside_the_kits_catalog():
    a = "1a2b3c4d5e6f" + "0" * 52
    assert bootstrap.confirm_word(a, "prod", CATALOG, "") == "accept 1a2b3c4d5e6f for prod"
    assert bootstrap.confirm_word(a, "prod", CATALOG, f"{CATALOG}.default.spans") == "accept 1a2b3c4d5e6f for prod"
    assert bootstrap.confirm_word(a, "staging", CATALOG, OTHER_TRACE) == f"accept 1a2b3c4d5e6f for staging and {OTHER_TRACE}"


@pytest.mark.parametrize("stale", [
    "yes",  # left by an earlier run, or typed from habit
    "accept " + "b" * 12 + " for prod and " + OTHER_TRACE,  # another release's
    "for staging",  # filled in below: another environment's
    "and another_catalog.t.s",  # filled in below: another table's
    "without the table",  # filled in below: the word without its trace part
    "in another case",  # filled in below: this run's word, its first letter capitalized
])
def test_a_yes_or_another_runs_word_accepts_nothing(ws, kit, stale):
    stale = {"for staging": accept_word(kit, "staging", OTHER_TRACE), "and another_catalog.t.s": accept_word(kit, trace="another_catalog.t.s"),
             "without the table": accept_word(kit), "in another case": accept_word(kit, trace=OTHER_TRACE).capitalize()}.get(stale, stale)
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm=stale)
    stop = out["rows"][-1]["detail"]
    assert results["stopped"] == "STOP" and f"type `{accept_word(kit, trace=OTHER_TRACE)}` in confirm" in stop
    assert "differs from dev's" in stop and "is in another catalog" in stop
    assert not [k for k in ws.grants if k[1].startswith("other_catalog")] and results[f"access {OTHER_TRACE}"] == "TODO"
    assert not any((inbox(ws) / "config/prod" / n).exists() for n in bootstrap.INPUT_FILES)
    row = next(r for r in out["rows"] if r["step"] == "confirm")
    assert row["result"] == "TODO" and f"`{stale}`" in row["detail"] and ("a yes counts for nothing" in row["detail"]) == (stale == "yes")


def test_the_word_accepts_the_grants_and_the_config_and_the_rows_say_so(ws, kit):
    w = accept_word(kit, trace=OTHER_TRACE)
    prepared(ws, kit, trace_table=OTHER_TRACE, confirm="")  # identities made; the inputs stop
    out, results = checked(ws, kit, trace_table=OTHER_TRACE)
    assert f"type `{w}` in confirm" in next(r["detail"] for r in out["rows"] if r["step"] == "trace access")
    assert f"type `{w}` in confirm" in next(r["detail"] for r in out["rows"] if r["step"] == "config changes")
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm=w)
    assert "stopped" not in results and results["config changes"] == "OK"
    assert next(r["detail"] for r in out["rows"] if r["step"] == "config changes").startswith(f"confirmed by `{w}`: ")
    for n in ("other_catalog", "other_catalog.traces", OTHER_TRACE):
        row = next(r for r in out["rows"] if r["step"] == f"access {n}")
        assert row["result"] == "DONE" and row["detail"].endswith(f"(accepted by `{w}`)")
    assert results["access system.lakeflow"] == "ALREADY" and results["trace table outside"] == "OK"  # kit.yaml's naming it, too
    assert next(r["detail"] for r in out["rows"] if r["step"] == "trace table outside").startswith(f"confirmed by `{w}`: ")


def test_a_trace_table_outside_the_kits_catalog_waits_for_the_word_even_when_cap_ci_already_reads_it(ws, kit):
    """The coach's case: cap-ci reads the table through a group or an earlier grant, so no grant waits, but a kit.yaml naming it
    would still have the kit's views copy another catalog's prompts. Its first write waits for the word."""
    ws.everyone["other_catalog"] = {"USE_CATALOG", "USE_SCHEMA", "SELECT"}
    prepared(ws, kit)  # the config stored; no trace table typed
    (inbox(ws) / "config/prod/kit.yaml").unlink()
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm="yes")
    stop = out["rows"][-1]["detail"]
    assert results["stopped"] == "STOP" and stop.startswith(f"kit.yaml would name the trace table {OTHER_TRACE}, which is outside")
    assert f"type `{accept_word(kit, trace=OTHER_TRACE)}` in confirm" in stop and "differs from dev's" not in stop
    assert not (inbox(ws) / "config/prod/kit.yaml").exists()
    out, results = checked(ws, kit, trace_table=OTHER_TRACE)
    assert results["trace table outside"] == "INFO" and f"`{accept_word(kit, trace=OTHER_TRACE)}`" in next(
        r["detail"] for r in out["rows"] if r["step"] == "trace table outside")
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm=accept_word(kit, trace=OTHER_TRACE))
    assert "stopped" not in results and results["trace table outside"] == "OK" and results["input kit.yaml"] == "DONE"
    assert OTHER_TRACE in (inbox(ws) / "config/prod/kit.yaml").read_text() and not [k for k in ws.grants if k[1].startswith("other")]
    out, results = prepared(ws, kit, trace_table=OTHER_TRACE, confirm="")  # stored: nothing waits any more
    assert "stopped" not in results and "trace table outside" not in results and results["input kit.yaml"] == "ALREADY"


def test_a_trace_table_in_the_kits_catalog_needs_no_word_for_itself(ws, kit):
    prepared(ws, kit)
    (inbox(ws) / "config/prod/kit.yaml").unlink()
    ws.known_tables.add(INSTALL_TRACE)
    out, results = prepared(ws, kit, trace_table=INSTALL_TRACE, confirm="")
    assert "stopped" not in results and "trace table outside" not in results and results["input kit.yaml"] == "DONE"


def test_a_grant_you_cant_make_is_a_fix_with_the_command_for_who_can(ws, kit):
    ws.everyone.pop("system.billing")
    ws.refuse_grants.add("system.billing")
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "access system.billing")
    assert row["result"] == "FIX" and "databricks grants update schema system.billing" in row["fix"]
    assert f'"principal": "{app(ws, "cap-ci")}", "add": ["USE_SCHEMA", "SELECT"]' in row["fix"]
    assert results["input kit.yaml"] == "DONE"  # the run went on


def test_the_kit_never_grants_on_system_ai(ws, kit):
    for securable, name in (("schema", "system.ai"), ("table", "system.ai.anything"), ("function", "system.ai.databricks-x"),
                            ("schema", "System.AI"), ("table", "SYSTEM.AI.spans")):
        with pytest.raises(bootstrap.Stop, match="never grants on system.ai"):
            bootstrap.grant(ws, securable, name, "someone", "cap-ci", ["EXECUTE"], True, [])
    assert ws.writes == []
    rows = []
    bootstrap.grant(ws, "schema", "system.ai_gateway", "someone", "cap-ci", ["SELECT"], False, rows)  # another schema
    assert rows[0]["result"] == "TODO"


@pytest.mark.parametrize("trace", ["system.ai.spans", "SYSTEM.ai.spans", "system.ai_gateway.spans"])
def test_a_trace_table_in_the_system_catalog_stops_before_anything_reads_it(ws, kit, trace):
    ws.known_tables.add(trace)
    ws.everyone[trace] = {"SELECT"}  # even when nothing would need granting
    out, results = prepared(ws, kit, trace_table=trace)
    assert results["stopped"] == "STOP" and "is in the system catalog" in out["rows"][-1]["detail"]
    assert "release" not in results and not [w for w in ws.writes if w[0] == "grant"]


def test_a_typed_trace_table_that_doesnt_exist_stops_before_any_grant_on_it(ws, kit):
    out, results = prepared(ws, kit, trace_table=f"{CATALOG}.default.nope")
    assert "table found: NotFound" in preflight_rows(out, 14)[1]["detail"]
    assert results["stopped"] == "STOP" and "check the trace_table widget" in out["rows"][-1]["detail"]
    assert not [k for k in ws.grants if k[1].endswith(".nope")]


def test_a_release_whose_preflight_table_isnt_this_notebooks_stops(tmp_path):
    (tmp_path / "docs").mkdir()
    text = (REPO / "docs/prerequisites.md").read_text()
    assert text.count("\n| 16 |") == 1
    (tmp_path / "docs/prerequisites.md").write_text(text.replace("\n| 16 |", "\n| 17 |"))
    with pytest.raises(bootstrap.Stop, match=r"pre-flight table has checks \[1, .*17\]"):
        bootstrap.preflight_table(tmp_path)


def test_every_client_call_the_notebook_makes_is_one_the_sdk_has():
    """The fake answers whatever it's asked, so a wrong name would pass every test above: each client.<service>.<method> in the
    notebook, and each workspace.<service>.<method> in the recovery notebook, must be a WorkspaceClient property and a method of that
    service's class in the pinned SDK."""
    from databricks.sdk import WorkspaceClient

    calls = set(re.findall(r"\bclient\.(\w+)\.(\w+)\(", (OPS / "bootstrap.py").read_text()))
    recovery = set(re.findall(r"\bworkspace\.(\w+)\.(\w+)\(", (OPS / "recovery.py").read_text()))
    assert len(calls) > 20 and recovery >= {("metastores", "current"), ("workspace", "export")}
    for service, method in sorted(calls | recovery):
        prop = getattr(WorkspaceClient, service, None)
        assert isinstance(prop, property), f"WorkspaceClient has no {service}"
        api = inspect.signature(prop.fget, eval_str=True).return_annotation
        assert callable(getattr(api, method, None)), f"{service} ({api.__name__}) has no {method}"


def test_a_grant_whose_state_you_cant_read_is_a_fix_with_the_command(ws, kit):
    ws.refuse_reads.add("system.billing")
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "access system.billing")
    assert row["result"] == "FIX" and "databricks grants update schema system.billing" in row["fix"]
    assert "PermissionDenied" in preflight_rows(out, 8)[1]["detail"] and results["input kit.yaml"] == "DONE"


def test_all_privileges_counts_as_every_privilege(ws, kit):
    ws.everyone["system.billing"] = {"ALL_PRIVILEGES"}
    out, results = prepared(ws, kit)
    assert results["access system.billing"] == "ALREADY" and out["preflight"]["8"] == "OK"
    assert not [w for w in ws.writes if w[0] == "grant" and w[2] == "system.billing"]


def test_check_8_asks_for_select_as_the_block_does_and_the_grant_adds_use_schema(ws, kit):
    ws.everyone["system.billing"] = {"SELECT"}
    out, results = prepared(ws, kit)
    assert out["preflight"]["8"] == "OK"  # the block's jq: SELECT
    assert results["access system.billing"] == "DONE"  # quickstart step 1's grant: USE_SCHEMA and SELECT
    assert ws.grants[("schema", "system.billing", app(ws, "cap-ci"))] == {"USE_SCHEMA"}


# PR-4a-5: cap-ci manages cap-eval, so Terraform can take cap-eval's rule set over.

def test_cap_ci_becomes_a_manager_of_cap_eval_in_terraforms_principal_form(ws, kit):
    out, results = prepared(ws, kit)
    assert results["manages cap-eval"] == "DONE"
    ci, ev = app(ws, "cap-ci"), app(ws, "cap-eval")
    _, rules = ws.rule_sets[rule_set_of(ev)]
    assert {(r.role, p) for r in rules for p in r.principals} == {(MANAGER.role, f"users/{ADMIN}"), (MANAGER.role, f"servicePrincipals/{ci}")}
    # main.tf's rule set names cap-ci by data.databricks_service_principal.ci.acl_principal_id, which is this form
    assert "data.databricks_service_principal.ci.acl_principal_id" in (REPO / "infra/terraform/workspace/main.tf").read_text()
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    assert results["manages cap-eval"] == "ALREADY" and ws.writes == writes


def test_the_manager_rule_keeps_every_rule_and_retries_a_moved_etag(ws, kit):
    ev = ws.add_sp("cap-eval")
    other = GrantRule(role="roles/servicePrincipal.user", principals=["groups/eval-runners"])
    ws.rule_sets[rule_set_of(ev.application_id)] = ("e0", [MANAGER, other])
    for name in ("cap-ci", "cap-probe", "cap-trial"):
        ws.add_sp(name)
    ws.conflicts = 1
    out, results = prepared(ws, kit, adopt=",".join(app(ws, n) for n in bootstrap.SERVICE_PRINCIPALS))
    _, rules = ws.rule_sets[rule_set_of(ev.application_id)]
    assert {(r.role, tuple(r.principals)) for r in rules} == {
        (MANAGER.role, (f"users/{ADMIN}", f"servicePrincipals/{app(ws, 'cap-ci')}")), (other.role, tuple(other.principals))}
    assert results["manages cap-eval"] == "DONE"


def test_check_says_what_the_manager_rule_would_do_and_writes_nothing(ws, kit):
    prepared(ws, kit)
    ev = app(ws, "cap-eval")
    ws.rule_sets[rule_set_of(ev)] = ("e9", [MANAGER])  # cap-ci's manager rule gone again (Terraform not applied, someone removed it)
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["manages cap-eval"] == "TODO" and ws.writes == writes
    assert ws.rule_sets[rule_set_of(ev)] == ("e9", [MANAGER])


def test_a_refused_read_of_cap_evals_rule_set_is_a_fix_and_the_run_goes_on(ws, kit):
    """After 2a-3b's apply, cap-eval's rule set is Terraform's. The admin, a workspace admin, can usually still read it, but if not,
    the identities step mustn't stop before the grants and the secret."""
    prepared(ws, kit)
    ev = rule_set_of(app(ws, "cap-eval"))
    get = ws.get_rule_set

    def refused(name, etag):
        if name == ev:
            raise PermissionDenied("not a manager")
        return get(name, etag)

    ws.account_access_control_proxy = SimpleNamespace(get_rule_set=refused, update_rule_set=ws.update_rule_set)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "manages cap-eval")
    assert row["result"] == "FIX" and "Terraform's" in row["fix"] and "main.tf" in row["fix"]
    assert results["run as"] == "ALREADY" and results["grant catalog"] == "ALREADY" and results["secret"] == "ALREADY"
    assert "stopped" not in results


def test_the_rule_rows_read_as_sentences(ws, kit):
    out, _ = prepared(ws, kit)
    out, _ = prepared(ws, kit)
    details = {r["step"]: r["detail"] for r in out["rows"]}
    assert details["run as"] == "you hold roles/servicePrincipal.user on cap-ci"
    assert details["manages cap-eval"] == "cap-ci holds roles/servicePrincipal.manager on cap-eval"


def test_a_refused_write_of_cap_evals_rule_set_is_a_fix_too(ws, kit):
    prepared(ws, kit)
    ev = rule_set_of(app(ws, "cap-eval"))
    ws.rule_sets[ev] = ("e5", [MANAGER])  # cap-ci not a manager yet
    update = ws.update_rule_set

    def refused(name, rule_set):
        if name == ev:
            raise PermissionDenied("not a manager")
        return update(name, rule_set)

    ws.account_access_control_proxy = SimpleNamespace(get_rule_set=ws.get_rule_set, update_rule_set=refused)
    out, results = prepared(ws, kit)
    assert results["manages cap-eval"] == "FIX" and "stopped" not in results and ws.rule_sets[ev] == ("e5", [MANAGER])


# PR-2b: the approvers account group, cap-approvers-<workspace_id>-<env>.

GROUP = "cap-approvers-1234-prod"
REVIEWERS_GROUP = "cap-reviewers-1234-prod"


def _group_id(ws, name: str) -> str:
    ids = [gid for gid, g in ws.account_groups.items() if g["displayName"] == name]
    assert len(ids) == 1, f"expected 1 group named {name}, got {ws.account_groups}"
    return ids[0]


def test_prepare_makes_the_approvers_account_group_with_you_in_it(ws, kit):
    out, results = prepared(ws, kit)
    assert results["approvers group"] == "DONE" and results["approver"] == "DONE", out["rows"]
    gid = _group_id(ws, GROUP)
    assert ws.account_groups[gid]["displayName"] == GROUP
    assert ws.account_groups[gid]["members"] == [{"value": ADMIN_ID, "$ref": f"Users/{ADMIN_ID}"}]
    assert record_of(ws)["approvers_group"] == {"name": GROUP, "id": gid, "made": "created"}
    assert ("account group", GROUP) in ws.writes and ("account group members", gid) in ws.writes
    assert not any(p.startswith(("POST /api/2.0/preview/scim", "PATCH /api/2.0/preview/scim")) for p in ws.api_paths)  # never local
    # Release Y: reviewers group created empty (admin NEVER auto-added), INFO row never blocks install/upgrade.
    assert results["reviewers group"] == "DONE" and results["reviewers"] == "INFO", out["rows"]
    rgid = _group_id(ws, REVIEWERS_GROUP)
    assert ws.account_groups[rgid]["members"] == []
    assert ("account group members", rgid) not in ws.writes
    assert record_of(ws)["reviewers_group"] == {"name": REVIEWERS_GROUP, "id": rgid, "made": "created"}


def test_the_group_name_is_terraforms():
    tf = (REPO / "infra/terraform/workspace/change_approvals.tf").read_text()
    assert 'approvers_group = "cap-approvers-${local.kit.workspace_id}-${var.environment}"' in tf
    assert bootstrap.APPROVERS.format(workspace_id="${local.kit.workspace_id}", env="${var.environment}") in tf
    ev_tf = (REPO / "infra/terraform/workspace/eval_results.tf").read_text()
    assert 'reviewers_group = "cap-reviewers-${local.kit.workspace_id}-${var.environment}"' in ev_tf
    assert bootstrap.REVIEWERS.format(workspace_id="${local.kit.workspace_id}", env="${var.environment}") in ev_tf


def test_terraform_creates_the_approvals_table_with_every_property_the_check_requires():
    """approvals.REQUIRED and LOG_RETENTION_DAYS against change_approvals.tf's creating commit: Terraform never changes it after
    (ignore_changes = all), so a property missing there would refuse the table for good."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("approvals", OPS / "cap_kit_ops/approvals.py")
    approvals = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(approvals)
    tf = (REPO / "infra/terraform/workspace/change_approvals.tf").read_text()
    block = tf[tf.index("  properties = {"):tf.index("  }", tf.index("  properties = {"))]
    found = dict(re.findall(r'"([^"]+)"\s*=\s*"([^"]*)"', block))
    assert {k: found.get(k) for k in approvals.REQUIRED} == approvals.REQUIRED
    assert approvals.retention_days(found.get(approvals.RETENTION)) >= approvals.LOG_RETENTION_DAYS
    assert approvals.table_problems("t", {**found, approvals.TABLE_ID: "t"}, "t") == []
    assert "ignore_changes  = all" in tf and "prevent_destroy = true" in tf


def test_check_shows_the_group_and_membership_to_do(ws, kit):
    prepared(ws, kit)
    ws.account_groups.clear()
    record = record_of(ws)
    del record["approvers_group"]
    (inbox(ws) / "config/prod/identities.json").write_text(json.dumps(record))
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["approvers group"] == "TODO" and "approver" not in results and ws.writes == writes


def test_an_account_that_bars_workspace_admins_gets_a_fix_and_the_run_goes_on(ws, kit):
    ws.refused.add("account group create")
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and f"An account admin creates the account group {GROUP}" in row["fix"]
    assert "approver" not in results and "stopped" not in results and results["grant catalog"] == "DONE"
    assert "approvers_group" not in record_of(ws)


def test_a_group_an_account_admin_made_is_adopted_only_by_its_typed_id(ws, kit):
    gid = ws.add_account_group(GROUP, manager=ADMIN)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and f"record doesn't name (ID {gid})" in row["detail"] and "stopped" not in results
    assert "approvers_group" not in record_of(ws) and ("account group members", gid) not in ws.writes
    out, results = prepared(ws, kit, adopt=gid)
    assert results["approvers group"] == "ADOPTED" and results["approver"] == "DONE", out["rows"]
    assert record_of(ws)["approvers_group"] == {"name": GROUP, "id": gid, "made": "adopted"}
    out, results = prepared(ws, kit, adopt=gid)
    assert results["approvers group"] == "ALREADY" and results["approver"] == "INFO"


def test_adopting_a_group_you_dont_manage_is_a_fix(ws, kit):
    gid = ws.add_account_group(GROUP)
    out, results = prepared(ws, kit, adopt=gid)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and "you don't manage" in row["detail"] and "approvers_group" not in record_of(ws)
    assert ("account group members", gid) not in ws.writes


def test_check_shows_a_missing_membership_to_do_and_adds_nobody(ws, kit):
    prepared(ws, kit)
    gid = _group_id(ws, GROUP)
    ws.account_groups[gid]["members"] = []
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["approvers group"] == "ALREADY" and results["approver"] == "TODO" and ws.writes == writes


def test_another_admins_prepare_never_joins_a_group_with_members_and_never_blocks_install(ws, kit):
    prepared(ws, kit)
    gid = _group_id(ws, GROUP)
    ws.account_groups[gid]["members"] = [{"value": "777", "$ref": "Users/777"}]  # a manager replaced the first approver
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approver")
    assert row["result"] == "INFO" and "1 direct member(s) who can approve; you're not one" in row["detail"]
    assert ws.account_groups[gid]["members"] == [{"value": "777", "$ref": "Users/777"}] and ws.writes == writes


def test_a_group_with_only_a_nested_group_or_an_sp_gets_its_first_person(ws, kit):
    prepared(ws, kit)
    gid = _group_id(ws, GROUP)
    ws.account_groups[gid]["members"] = [{"value": "5", "$ref": "Groups/5"}, {"value": "6", "$ref": "ServicePrincipals/6"}]
    out, results = prepared(ws, kit)
    assert results["approver"] == "DONE" and {"value": ADMIN_ID, "$ref": f"Users/{ADMIN_ID}"} in ws.account_groups[gid]["members"]


def test_check_mode_never_adopts(ws, kit):
    prepared(ws, kit)
    record = record_of(ws)
    gid = record.pop("approvers_group")["id"]
    (inbox(ws) / "config/prod/identities.json").write_text(json.dumps(record))
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1", adopt=gid, recovery=True)
    assert results["approvers group"] == "TODO" and "approvers_group" not in record_of(ws)


@pytest.mark.parametrize("change, says", [
    (lambda ws, record: record["approvers_group"].update(id="1"), "the record names group 1"),
    (lambda ws, record: ws.account_groups.clear(), "no account group of that name exists"),
    (lambda ws, record: ws.add_account_group(GROUP), "2 account groups are named"),
    (lambda ws, record: ws.add_account_group(GROUP.upper()), "differs from cap-approvers-1234-prod only in case"),
])
def test_a_record_and_an_account_that_disagree_are_a_fix_that_holds_install(ws, kit, change, says):
    prepared(ws, kit)
    record = record_of(ws)
    change(ws, record)
    (inbox(ws) / "config/prod/identities.json").write_text(json.dumps(record))
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and says in row["detail"] and "stopped" not in results, row
    assert "approver" not in results


@pytest.mark.parametrize("members, managers, says", [
    ([{"value": "777", "$ref": "Users/777"}], [ADMIN], "1 member(s) besides you"),
    ([], [ADMIN, "squatter@example.invalid"], "also managed by users/squatter@example.invalid"),
])
def test_a_group_someone_else_could_still_steer_is_never_adopted(ws, kit, members, managers, says):
    gid = ws.add_account_group(GROUP)
    ws.account_groups[gid]["members"] = members
    ws.rule_sets[f"accounts/{ACCOUNT}/groups/{gid}/ruleSets/default"] = (
        "g0", [GrantRule(role="roles/group.manager", principals=[f"users/{m}" for m in managers])])
    out, results = prepared(ws, kit, adopt=gid)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and says in row["detail"] and "approvers_group" not in record_of(ws), row
    assert ("account group members", gid) not in ws.writes


def test_a_rule_set_you_cant_read_means_you_dont_manage_it(ws, kit):
    gid = ws.add_account_group(GROUP, manager=ADMIN)
    get = ws.get_rule_set

    def refused(name, etag):
        if "/groups/" in name:
            raise PermissionDenied("a response body")
        return get(name, etag)

    ws.account_access_control_proxy = SimpleNamespace(get_rule_set=refused, update_rule_set=ws.update_rule_set)
    out, results = prepared(ws, kit, adopt=gid)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and "you don't manage" in row["detail"] and "approvers_group" not in record_of(ws)


def test_an_unexpected_answer_to_the_add_is_a_fix_naming_its_class(ws, kit, monkeypatch):
    scim = ws.account_scim

    def broken(method, path, query, body):
        if method == "PATCH":
            raise InternalError("a response body that must not be shown")
        return scim(method, path, query, body)

    monkeypatch.setattr(ws, "account_scim", broken)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approver")
    assert row["result"] == "FIX" and "answered InternalError when adding you" in row["detail"] and "stopped" not in results
    assert "response body" not in json.dumps(out["rows"])


def test_adopting_a_group_with_only_you_in_it(ws, kit):
    gid = ws.add_account_group(GROUP, manager=ADMIN)
    ws.account_groups[gid]["members"] = [{"value": ADMIN_ID, "$ref": f"Users/{ADMIN_ID}"}]
    out, results = prepared(ws, kit, adopt=gid)
    assert results["approvers group"] == "ADOPTED" and results["approver"] == "INFO" and ("account group members", gid) not in ws.writes


def test_the_group_already_recorded_names_its_other_managers(ws, kit):
    prepared(ws, kit)
    gid = _group_id(ws, GROUP)
    name = f"accounts/{ACCOUNT}/groups/{gid}/ruleSets/default"
    ws.rule_sets[name] = ("g1", ws.rule_sets[name][1] + [GrantRule(role="roles/group.manager", principals=["users/other@example.invalid"])])
    out, results = prepared(ws, kit)
    assert "also managed by users/other@example.invalid" in next(r["detail"] for r in out["rows"] if r["step"] == "approvers group")


def test_an_unexpected_answer_from_the_proxy_is_a_fix_naming_its_class(ws, kit, monkeypatch):
    def broken(method, path, query, body):
        raise InternalError("a response body that must not be shown")

    monkeypatch.setattr(ws, "account_scim", broken)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and "answered InternalError" in row["detail"] and "response body" not in json.dumps(out["rows"])


def test_a_create_that_returns_no_id_is_a_fix(ws, kit, monkeypatch):
    scim = ws.account_scim
    monkeypatch.setattr(ws, "account_scim", lambda m, p, q, b: {} if m == "POST" else scim(m, p, q, b))
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "approvers group")
    assert row["result"] == "FIX" and "its ID wasn't returned" in row["detail"] and "approvers_group" not in record_of(ws)


def test_install_waits_for_a_group_fix_and_remove_doesnt(ws, kit):
    installed_for_removal(ws, kit)
    record = record_of(ws)
    record["approvers_group"]["id"] = "1"
    (inbox(ws) / "config/prod/identities.json").write_text(json.dumps(record))
    out, results = remove_run(ws, kit)
    assert results["approvers group"] == "FIX" and ws.run_now_params[-1] == bootstrap.REMOVE_DRY and "stopped" not in results
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    assert results["stopped"] == "STOP" and "approvers group" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("refused, step", [("account groups", "approvers group"), ("account group members", "approver")])
def test_a_refused_read_or_member_change_is_a_fix(ws, kit, refused, step):
    if refused == "account group members":
        ws.add_account_group(GROUP, manager=ADMIN)
        gid = next(iter(ws.account_groups))
        ws.refused.add(refused)
        out, results = prepared(ws, kit, adopt=gid)
    else:
        ws.refused.add(refused)
        out, results = prepared(ws, kit)
    assert results[step] == "FIX" and "stopped" not in results, out["rows"]
    says = "can't read or make account groups" if step == "approvers group" else "can't change"
    assert says in next(r["detail"] for r in out["rows"] if r["step"] == step)


def test_a_member_that_doesnt_show_after_the_add_stops_the_run(ws, kit, monkeypatch):
    scim = ws.account_scim

    def drops(method, path, query, body):
        answer = scim(method, path, query, body)
        if method == "PATCH":
            ws.account_groups[path.rsplit("/", 1)[1]]["members"] = []
        return answer

    monkeypatch.setattr(ws, "account_scim", drops)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "its members don't show you" in out["rows"][-1]["detail"]


def test_removal_names_the_approvers_group():
    assert "the approvers account group cap-approvers-<workspace_id>-<env>" in bootstrap.REMOVAL_LEAVES
    assert "the blind-reviewers account group cap-reviewers-<workspace_id>-<env>" in bootstrap.REMOVAL_LEAVES


def test_reviewers_group_empty_never_blocks_install_and_adopts_empty_only(ws, kit):
    rgid = ws.add_account_group(REVIEWERS_GROUP, manager=ADMIN)
    # Without adopt ID, existing unrecorded reviewers group is a FIX and never adds admin.
    out, results = prepared(ws, kit)
    assert results["reviewers group"] == "FIX" and "reviewers_group" not in record_of(ws)
    assert ("account group members", rgid) not in ws.writes
    # With a member already present, adopt refuses so nobody pre-populated it.
    ws.account_groups[rgid]["members"] = [{"value": "777", "$ref": "Users/777"}]
    out, results = prepared(ws, kit, adopt=rgid)
    assert results["reviewers group"] == "FIX" and "adopt only an empty group" in next(r["detail"] for r in out["rows"] if r["step"] == "reviewers group")
    # Empty managed group adopts cleanly, stays empty, and emits INFO (never TODO/FIX) so not_ready passes.
    ws.account_groups[rgid]["members"] = []
    out, results = prepared(ws, kit, adopt=rgid)
    assert results["reviewers group"] == "ADOPTED" and results["reviewers"] == "INFO"
    assert ws.account_groups[rgid]["members"] == [] and ("account group members", rgid) not in ws.writes
    assert record_of(ws)["reviewers_group"] == {"name": REVIEWERS_GROUP, "id": rgid, "made": "adopted"}
    reviewer_rows = [r for r in out["rows"] if r["step"] in ("reviewers group", "reviewers")]
    bootstrap.not_ready(reviewer_rows, "upgrade")  # empty reviewers group must NOT block upgrade or install


# Check 3 on a re-run (PR-4a-6): bundles/core's schemas, cap-ci's, left out when this environment's install record exists.

def install_record(release="03401a84ccc74e62954ffe5d2f5d86d5da11566c3ecbbc2b4ca6bcc669edd10d", env="prod", status="started",
                   extra=None) -> bytes:
    return json.dumps({"environment": env, "release": release, "commit": "c" * 40, "status": status,
                       "started_at": "2026-11-23T18:41:09Z", "finished_at": None, **(extra or {})}).encode()


def reinstalled(ws, kit, extra=(), owner=None):
    """A prepare run, then core's eight schemas as cap-deploy's first deploy leaves them (cap-ci's, unless owner says otherwise)."""
    prepared(ws, kit)
    ci = app(ws, "cap-ci")
    ws.extra_schemas[CATALOG] = [(s, owner or ci) for s in bootstrap.KIT_SCHEMAS] + list(extra)
    return ci, f"/Workspace/Users/{ci}/.cap-deploy/install.json"


def test_a_rerun_of_this_install_doesnt_count_cores_schemas_cap_ci_owns(ws, kit):
    ci, at = reinstalled(ws, kit)
    ws.files[at] = install_record()
    out, _ = prepared(ws, kit)

    rows = preflight_rows(out, 3)
    assert out["preflight"]["3"] == "OK"
    assert rows[1]["detail"].startswith("schemas besides information_schema, default and the bootstrap's own: []")
    left_out = f"(left out as this install's, cap-ci's: {', '.join(sorted(bootstrap.KIT_SCHEMAS))}; its record {at}: release 03401a84ccc7, started)"
    assert rows[1]["detail"].endswith(left_out) and rows[3]["detail"] == f"cap_* schemas besides the bootstrap's own (0 expected): 0 {left_out}"


APPLIED, FINISHED = "2026-11-27T03:16:27Z", "2026-11-27T03:17:23Z"


@pytest.mark.parametrize("record, result, note", [
    # a finished install: its final plan had no changes, so the published config was the kit's then
    ({"status": "finished", "extra": {"finished_at": FINISHED, "terraform_apply_started_at": APPLIED}}, "OK", None),
    ({"status": "finished", "extra": {"finished_at": FINISHED}}, "OK", None),  # an older record, finished
    # started, Terraform's apply begun: it may have failed with someone else's config imported, not replaced (the verifier, #230)
    ({"extra": {"terraform_apply_started_at": APPLIED}}, "INFO", "release 03401a84ccc7, started, not a finished install"),
    ({"extra": {"terraform_apply_started_at": None}}, "INFO", "release 03401a84ccc7, started, not a finished install"),
    ({"status": "finished", "extra": {"finished_at": FINISHED, "terraform_apply_started_at": True}}, "INFO",
     "isn't a record cap-deploy reads"),  # a field cap-deploy would refuse
    ({"env": "dev", "status": "finished", "extra": {"finished_at": FINISHED}}, "INFO", "is environment dev's install record, not prod's"),
    (None, "INFO", ""),  # no record: no note, as on a first install
])
def test_on_a_rerun_check_6_reads_a_published_config_as_this_installs_once_it_finished(ws, kit, record, result, note):
    ci, at = reinstalled(ws, kit)
    if record is not None:
        ws.files[at] = install_record(**record)
    ws.coding_agent_configs.update(coding_agent_configs=[{}])
    out, _ = prepared(ws, kit)

    config = next(r for r in preflight_rows(out, 6) if r["detail"].startswith("coding-agent config: "))
    assert out["preflight"]["6"] == result and config["result"] == result
    if result == "OK":
        assert config["detail"] == (f"coding-agent config: {bootstrap.OWN_CONFIG} (its record {at}: release 03401a84ccc7, "
                                    f"finished {FINISHED})") and config["fix"] == ""  # no "save it first"
        assert "unless someone has published another since" in config["detail"]  # the record can't show a later publish
    else:
        good, fix = bootstrap.preflight_table(REPO)[6]
        assert config["fix"] == f"{fix} (Good: {good}.)"
        if note:  # why it isn't this install's, naming the record
            assert config["detail"].startswith("coding-agent config: published: step 4 replaces it (") and note in config["detail"]
            assert at in config["detail"] and config["detail"].endswith(")")
        else:
            assert config["detail"] == "coding-agent config: published: step 4 replaces it"


def test_check_6_with_nothing_published_reads_no_install_record(ws, kit):
    ci, at = reinstalled(ws, kit)
    ws.files[at] = install_record(status="finished", extra={"finished_at": FINISHED})
    reads = []
    export = ws.workspace.export
    ws.workspace.export = lambda path, format=None: reads.append(path) or export(path, format=format)
    out, _ = prepared(ws, kit)
    assert out["preflight"]["6"] == "OK" and "coding-agent config: none published" in [r["detail"] for r in preflight_rows(out, 6)]
    assert reads.count(at) == 2  # the stored-widgets read (release J: the applied kit.yaml's digest is in the record) and check 3's


@pytest.mark.parametrize("case, why", [
    ("no record", "no install record at"),
    ("another environment", "is environment dev's install record, not prod's"),
    ("unreadable", "can't be read (PermissionDenied)"),
    ("not JSON", "isn't an install record"),
    ("not a record", "isn't an install record"),
    ("not base64", "isn't an install record"),
    ("unknown status", "isn't an install record"),
])
def test_without_this_environments_install_record_cores_schemas_still_count(ws, kit, case, why):
    ci, at = reinstalled(ws, kit)
    if case == "another environment":
        ws.files[at] = install_record(env="dev")
    elif case == "unreadable":
        ws.files[at] = install_record()
        ws.refused.add("workspace")
    elif case == "not JSON":
        ws.files[at] = b"{nope"
    elif case == "not a record":
        ws.files[at] = json.dumps({"environment": "prod"}).encode()
    elif case == "not base64":
        ws.workspace = SimpleNamespace(export=lambda path, format=None: SimpleNamespace(content="not base64!"))
    elif case == "unknown status":
        ws.files[at] = install_record(status="done")
    out, _ = prepared(ws, kit)

    rows = preflight_rows(out, 3)
    assert out["preflight"]["3"] == "FIX" and rows[3]["detail"].startswith("cap_* schemas besides the bootstrap's own (0 expected): 8 ")
    assert f"(cap-ci's {', '.join(sorted(bootstrap.KIT_SCHEMAS))} counted: " in rows[1]["detail"] and why in rows[1]["detail"]
    assert at in rows[1]["detail"] and "response body" not in json.dumps(out)


def test_only_cores_schemas_that_cap_ci_owns_are_left_out(ws, kit):
    ci, at = reinstalled(ws, kit, extra=[("cap_extra", None), ("cap_gateway", "someone")])
    ws.extra_schemas[CATALOG][-2] = ("cap_extra", ci)  # cap-ci's, but not one of core's
    ws.files[at] = install_record()
    out, _ = prepared(ws, kit)

    rows = preflight_rows(out, 3)
    assert out["preflight"]["3"] == "FIX" and rows[1]["detail"].startswith('schemas besides information_schema, default and the '
                                                                            'bootstrap\'s own: ["cap_extra", "cap_gateway"]')
    assert rows[3]["detail"].startswith("cap_* schemas besides the bootstrap's own (0 expected): 2 ")


def test_someone_elses_schemas_of_cores_names_are_counted_with_no_record_read(ws, kit):
    _, at = reinstalled(ws, kit, owner="another-installs-ci")
    ws.files[at] = install_record()
    out, _ = prepared(ws, kit)

    rows = preflight_rows(out, 3)
    assert out["preflight"]["3"] == "FIX" and "left out" not in rows[1]["detail"] and "counted" not in rows[1]["detail"]


def test_the_record_is_looked_for_in_the_stored_kit_yamls_kit_folder_or_else_cap_cis_home(ws, kit):
    ci, home = reinstalled(ws, kit)
    stored = inbox(ws) / "config" / "prod" / "kit.yaml"
    assert f'kit_folder: "/Workspace/Users/{ci}"' in stored.read_text()  # what the notebook renders: cap-ci's home
    elsewhere = "/Workspace/Users/kit-admin/kit"
    stored.write_text(stored.read_text().replace(f'kit_folder: "/Workspace/Users/{ci}"', f'kit_folder: "{elsewhere}"'))
    ws.files[home] = install_record()  # at cap-ci's home, which this kit.yaml doesn't name: not this install's
    out, _ = prepared(ws, kit)
    assert out["preflight"]["3"] == "FIX" and f"no install record at {elsewhere}/.cap-deploy/install.json" in preflight_rows(out, 3)[1]["detail"]

    ws.files[f"{elsewhere}/.cap-deploy/install.json"] = install_record()
    out, _ = prepared(ws, kit)
    assert out["preflight"]["3"] == "OK"

    stored.unlink()  # no stored kit.yaml (it's rendered after pre-flight): cap-ci's home, which the render names
    out, _ = prepared(ws, kit)
    assert out["preflight"]["3"] == "OK" and f"its record {home}" in preflight_rows(out, 3)[1]["detail"]


def test_a_first_run_reads_no_install_record_even_with_cores_schemas_there(ws, kit):
    """Before the identities step has run there's no cap-ci to own anything, so nothing is left out and no record is read."""
    calls = []
    ws.workspace = SimpleNamespace(export=lambda path, format=None: calls.append(path))
    ws.extra_schemas[CATALOG] = [(s, "someones-ci") for s in bootstrap.KIT_SCHEMAS]
    out, _ = prepared(ws, kit)
    assert out["preflight"]["3"] == "FIX" and preflight_rows(out, 3)[3]["detail"] == "cap_* schemas besides the bootstrap's own (0 expected): 8"
    assert calls == []


def test_a_stored_kit_yaml_without_a_kit_folder_line_looks_in_cap_cis_home(ws, kit):
    ci, home = reinstalled(ws, kit)
    stored = inbox(ws) / "config" / "prod" / "kit.yaml"
    stored.write_text("\n".join(line for line in stored.read_text().splitlines() if not line.startswith("kit_folder:")) + "\n")
    ws.files[home] = install_record()
    out, _ = prepared(ws, kit)
    assert out["preflight"]["3"] == "OK" and f"its record {home}" in preflight_rows(out, 3)[1]["detail"]


def test_a_schema_listing_that_fails_reads_no_record_and_the_lines_name_the_error(ws, kit):
    _, at = reinstalled(ws, kit)
    ws.files[at] = install_record()
    calls = []

    def export(path, format=None):
        calls.append(path)
        raise NotFound(path)
    ws.workspace = SimpleNamespace(export=export)

    def refused(catalog_name):
        raise PermissionDenied("User does not have USE_CATALOG on the catalog")  # every pre-flight line names its error's first line (failed())
    ws.schemas = SimpleNamespace(get=ws.schemas.get, create=ws.schemas.create, list=refused)
    out, _ = prepared(ws, kit)

    rows = preflight_rows(out, 3)
    assert out["preflight"]["3"] == "FIX" and rows[1]["detail"].startswith("schemas besides information_schema, default and the "
                                                                            "bootstrap's own: PermissionDenied: User does not have")
    assert "left out" not in json.dumps(rows) and "counted:" not in json.dumps(rows)
    assert calls == [at]  # the stored-widgets read (release J) alone: check 3 reads none when it can't list the schemas


def test_the_kits_schemas_and_the_record_are_cores_and_cap_deploys():
    core = re.findall(r"^\s+name: (cap_\w+)$", (REPO / "bundles/core/resources/schemas.yml").read_text(), re.M)
    assert sorted(core) == sorted(bootstrap.KIT_SCHEMAS) and len(core) == 8
    assert re.search(r'^RECORD = "(.*)"$', (OPS / "cap_kit_ops/deploy.py").read_text(), re.M)[1] == bootstrap.INSTALL_RECORD


# install, part one (PR-4b-1): the cap-deploy Job, made or reset from the stored release, never started.

INSTALL_TRACE = f"{CATALOG}.default.unity_gateway_otel_spans"


def installed_job(ws, kit, **widgets):
    """prepare with a trace table typed (so nothing is left to fix), then install with the same widgets."""
    ws.known_tables.add(INSTALL_TRACE)
    widgets.setdefault("trace_table", INSTALL_TRACE)
    prepared(ws, kit, **widgets)
    widgets.setdefault("confirm", "yes")
    widgets.setdefault("warehouse", "wh1")
    return run(ws, mode="install", release=kit["anchor"], source=notebook(kit), **widgets)


# Clean room 4a: nothing recorded the bootstrap's mint of cap-trial's secret in cap_obs.secret_expiry, so the command center showed
# "No secret recorded yet" and would never warn before it ran out.
EXPIRY = f"{CATALOG}.cap_obs.secret_expiry"


def test_a_first_prepare_says_the_expiry_waits_for_install(ws, kit):
    out, results = prepared(ws, kit)
    assert results["secret expiry"] == "INFO" and "doesn't exist yet" in next(r["detail"] for r in out["rows"] if r["step"] == "secret expiry")
    assert ws.statements == [] and ws.expiry_rows == []


def test_prepare_records_cap_trials_secret_once_the_table_exists_and_only_once(ws, kit):
    prepared(ws, kit)  # mints the secret; the table isn't there yet
    ws.known_tables.add(EXPIRY)  # Terraform made it at install
    out, results = prepared(ws, kit)
    minted = next(iter(ws.sp_secrets[ws.sps["cap-trial"][0].id]))
    assert results["secret expiry"] == "DONE" and ws.expiry_rows == [{
        "application_id": app(ws, "cap-trial"), "secret_id": minted, "expire_time": f"{NOW + timedelta(days=bootstrap.SECRET_DAYS):%Y-%m-%dT%H:%M:%SZ}"}]
    assert all(minted not in statement and app(ws, "cap-trial") not in statement for statement, _ in ws.statements)  # values as parameters
    out, results = prepared(ws, kit)
    assert results["secret expiry"] == "ALREADY" and len(ws.expiry_rows) == 1


def test_check_runs_no_sql_and_records_nothing(ws, kit):
    """The verifier: check, reopen and remove must not fail on a warehouse or a grant they don't need."""
    prepared(ws, kit)
    ws.known_tables.add(EXPIRY)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1",
                       confirm=bootstrap.confirm_word(kit["anchor"], "prod", CATALOG, ""))
    assert "secret expiry" not in results and ws.statements == [] and ws.expiry_rows == []


def test_a_failure_to_record_is_a_fix_row_and_stops_nothing(ws, kit):
    prepared(ws, kit)
    ws.known_tables.add(EXPIRY)
    ws.statement_states = ["FAILED"]
    out, results = prepared(ws, kit)
    assert results["secret expiry"] == "FIX" and "stopped" not in results and "TABLE_OR_VIEW_NOT_FOUND" in next(
        r["detail"] for r in out["rows"] if r["step"] == "secret expiry")


def test_a_table_that_cant_be_checked_is_a_fix_row(ws, kit):
    prepared(ws, kit)

    def refused(full_name):
        raise PermissionDenied("a response body about the schema\nmore")

    ws.tables.exists = refused
    out, results = prepared(ws, kit)
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "secret expiry")
    assert results["secret expiry"] == "FIX" and "stopped" not in results and "PermissionDenied" in detail and "more" not in detail

    def cut(full_name):
        raise ConnectionError("a body about the network")

    ws.tables.exists = cut
    out, results = prepared(ws, kit)
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "secret expiry")
    assert results["secret expiry"] == "FIX" and "stopped" not in results and "ConnectionError" in detail and "body" not in detail


def test_install_records_the_expiry_after_its_run(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    ws.known_tables.add(EXPIRY)  # as Terraform makes it during the run; install's own check first shows it missing as INFO
    record_for(ws, "finished", kit["anchor"])  # what cap-deploy's run leaves (the fake's run writes no record)
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), trace_table=INSTALL_TRACE, confirm="yes",
                       warehouse="wh1")
    expiry = [r["result"] for r in out["rows"] if r["step"] == "secret expiry"]
    assert expiry == ["DONE", "ALREADY"] and "stopped" not in results and results["deploy result"] == "OK" and len(ws.expiry_rows) == 1


def test_a_failed_statement_stops_with_its_state_and_first_line(ws):
    ws.statement_states = ["FAILED"]
    with pytest.raises(bootstrap.Stop) as stopped:
        bootstrap.run_sql(ws, "wh1", "SELECT 1", {}, sleep=lambda s: None)
    assert "ended FAILED: [TABLE_OR_VIEW_NOT_FOUND] a line" in str(stopped.value) and "more" not in str(stopped.value)


def test_a_statement_still_running_is_cancelled(ws):
    ws.statement_states = ["RUNNING"]
    with pytest.raises(bootstrap.Stop) as stopped:
        bootstrap.run_sql(ws, "wh1", "SELECT 1", {}, sleep=lambda s: None)
    assert "still RUNNING after 6 min, and is cancelled" in str(stopped.value) and ws.cancelled == ["s1"]


def test_the_catalog_is_quoted_in_identifiers_string(ws, kit):
    prepared(ws, kit)
    ws.known_tables.add(EXPIRY)
    prepared(ws, kit)
    assert {params["tbl"] for _, params in ws.statements} == {f"`{CATALOG}`.cap_obs.secret_expiry"}


def test_a_starting_warehouse_is_waited_for(ws):
    ws.statement_states = ["PENDING", "RUNNING", "SUCCEEDED"]
    slept = []
    assert bootstrap.run_sql(ws, "wh1", "SELECT 1", {}, sleep=slept.append) == [] and slept == [10, 10]


# Clean room 4a: workspace mode made no developer page, the plan's seventh human action.

def quickstart_sed(text: str, host: str, catalog: str, env: str) -> str:
    """Quickstart step 8's own sed line, run with bash on the page: the notebook's render must equal it."""
    line = next(row.strip() for row in (REPO / "docs" / "quickstart.md").read_text().splitlines()
                if row.strip().startswith("sed -e \"s#<workspace URL>#$KIT_HOST#g"))
    command = line.split(" docs/developers.md")[0]  # the sed itself, reading stdin rather than the repo's file
    return subprocess.run(["bash", "-c", command], input=text, capture_output=True, text=True, check=True,
                          env={"PATH": "/usr/bin:/bin", "KIT_HOST": host, "KIT_CATALOG": catalog, "KIT_ENV": env}).stdout


def test_install_writes_the_developer_page_as_the_quickstart_renders_it(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    assert not (inbox(ws) / "developers").exists()  # prepare writes none: the installer isn't published yet
    record_for(ws, "finished", kit["anchor"])
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), trace_table=INSTALL_TRACE, confirm="yes",
                       warehouse="wh1")
    folder = inbox(ws) / "developers"
    page = (folder / "developers-prod.md").read_text()
    source = (REPO / "docs" / "developers.md").read_text()
    assert page == quickstart_sed(source, ws.config.host, CATALOG, "prod") and "<catalog>" not in page and CATALOG in page
    assert (folder / "developer-machine-prod.md").read_text() == (REPO / "docs" / "developer-machine.md").read_text()
    assert results["developer page"] == "INFO" and "stopped" not in results and "developer_pages" not in out
    row = next(r for r in out["rows"] if r["step"] == "developer page")
    assert str(folder / "developers-prod.md") in row["detail"] and f"--host {ws.config.host} " in row["fix"]


def test_a_developer_page_that_cant_be_written_is_a_fix_row(ws, kit):
    """The verifier: the install itself finished, so a failed write mustn't read as a stopped install."""
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "finished", kit["anchor"])
    (inbox(ws) / "developers").write_text("a file where the folder goes")
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), trace_table=INSTALL_TRACE, confirm="yes",
                       warehouse="wh1")
    assert results["developer page"] == "FIX" and "stopped" not in results and results["install record"] == "OK"


def test_prepare_and_check_write_no_developer_page_and_keep_it_out_of_their_output(ws, kit):
    out, _ = prepared(ws, kit)
    assert not (inbox(ws) / "developers").exists() and "developer_pages" not in out
    out, _ = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert not (inbox(ws) / "developers").exists() and "developer_pages" not in out


def test_install_makes_the_deploy_job_from_the_stored_release(ws, kit):
    out, results = installed_job(ws, kit)

    assert results["deploy job"] == "DONE" and results["deploy job access"] == "OK"
    assert [w for w in ws.writes if w[0].startswith("job")] == [("job create", 1000)]
    settings = ws.deploy_jobs[1000]["settings"]
    releases = f"{ws.root}/{CATALOG}/cap_ops/releases".replace(str(ws.root), "/Volumes")
    folder = f"{releases}/{kit['anchor']}"
    wheel = next(n for n in out["stored"] if n.endswith(".whl"))
    assert settings["name"] == "cap-deploy-prod" and settings["tags"] == {"cap_kit": "bootstrap", "cap_env": "prod"}
    assert settings["run_as"] == {"service_principal_name": app(ws, "cap-ci")}
    assert settings["max_concurrent_runs"] == 1 and settings["queue"] == {"enabled": True} and settings["timeout_seconds"] == 3600
    assert settings["environments"] == [{"environment_key": "deploy", "spec": {
        "environment_version": "4", "dependencies": [f"{folder}/{wheel}", "databricks-sdk==0.168.0"]}}]
    task = settings["tasks"][0]
    assert len(settings["tasks"]) == 1 and task["disable_auto_optimization"] is True and task["timeout_seconds"] == 3600
    assert task["python_wheel_task"] == {"package_name": "cap_kit_ops", "entry_point": "run", "parameters": [
        "--release-zip", f"{folder}/cap-kit-{kit['commit'][:12]}.zip", "--release", kit["anchor"], "--env", "prod",
        "--mode", "{{job.parameters.mode}}", "--dry-run={{job.parameters.dry_run}}", "--discard-history={{job.parameters.discard_history}}",
        "--job-run", "{{job.run_id}}", "--config", f"{releases}/config/prod", "--change-id={{job.parameters.change}}",
        "--plan-run={{job.parameters.plan_run}}", "--approvers-group", next(iter(ws.account_groups))]}
    # PR-2a-7: Job parameters pick the mode (drift-check by default), so a run-now never overrides the argv cap-deploy checks. PR-2b-3b adds
    # the change and the plan run (empty by default), and binds the approvers group as a literal, which a run-now can't swap.
    # The nightly drift check: shipped paused at 03:30 UTC, and the mode's default is drift-check, since a scheduled run takes the defaults
    assert settings["schedule"] == {"quartz_cron_expression": "0 30 3 * * ?", "timezone_id": "UTC", "pause_status": "PAUSED"}
    assert settings["parameters"] == [{"name": "mode", "default": "drift-check"}, {"name": "dry_run", "default": "false"},
                                      {"name": "discard_history", "default": "false"}, {"name": "change", "default": ""},
                                      {"name": "plan_run", "default": ""}]
    assert wheel == f"cap_kit_ops-0.1.0+{kit['commit'][:12]}-py3-none-any.whl"
    assert not any("runs/submit" in p for p in ws.api_paths)  # the Job, never a one-time submit


def test_install_again_resets_the_job_it_made_to_the_spec(ws, kit):
    installed_job(ws, kit)
    ws.deploy_jobs[1000]["settings"]["max_concurrent_runs"] = 5  # changed by hand since
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)

    assert results["deploy job"] == "DONE" and "reset to this release's spec" in next(r for r in out["rows"] if r["step"] == "deploy job")["detail"]
    assert list(ws.deploy_jobs) == [1000] and ws.deploy_jobs[1000]["settings"]["max_concurrent_runs"] == 1
    assert [w for w in ws.writes if w[0].startswith("job")] == [("job create", 1000), ("job reset", 1000)]
    assert [w for w in ws.writes if w[0] == "run now"] == [("run now", 1000), ("run now", 1000)]  # nothing was going: a new run each


def test_install_on_a_fresh_environment_makes_what_prepare_made_and_stops_at_the_word_before_any_job(ws, kit):
    ready(ws, kit)
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1")

    assert first_of(out, "store") == "DONE" and first_of(out, "sp cap-ci") == "DONE"  # since release J, install does prepare's steps
    assert results["stopped"] == "STOP" and "in confirm" in out["rows"][-1]["detail"] and ws.deploy_jobs == {}


@pytest.mark.parametrize("creator, tags, message", [
    ("someone@example.invalid", {"cap_kit": "bootstrap"}, "made by someone@example.invalid), and this notebook didn't make it"),
    (ADMIN, {}, f"made by {ADMIN}), and this notebook didn't make it"),
])
def test_a_job_of_that_name_this_notebook_didnt_make_stops_install(ws, kit, creator, tags, message):
    ws.deploy_jobs[7] = {"job_id": 7, "creator_user_name": creator, "settings": {"name": "cap-deploy-prod", "tags": tags}}
    out, results = installed_job(ws, kit)

    assert results["stopped"] == "STOP" and message in out["rows"][-1]["detail"]
    assert not [w for w in ws.writes if w[0].startswith("job")] and ws.deploy_jobs[7]["settings"] == {"name": "cap-deploy-prod", "tags": tags}


@pytest.mark.parametrize("page_size", [0, 1])
def test_two_jobs_of_that_name_stop_install(ws, kit, page_size):
    ws.jobs_page_size = page_size  # 1: the second is on the next page
    for i in (7, 8):
        ws.deploy_jobs[i] = {"job_id": i, "creator_user_name": ADMIN, "settings": {"name": "CAP-deploy-prod", "tags": {"cap_kit": "bootstrap"}}}
    out, results = installed_job(ws, kit)

    assert results["stopped"] == "STOP" and "2 Jobs are named cap-deploy-prod" in out["rows"][-1]["detail"]
    assert not [w for w in ws.writes if w[0].startswith("job")]


def test_a_job_that_doesnt_read_back_as_the_spec_stops_install(ws, kit):
    ws.drop_on_read = "run_as"
    out, results = installed_job(ws, kit)

    assert results["stopped"] == "STOP" and "doesn't read back as this release's spec" in out["rows"][-1]["detail"]
    assert "deploy job" not in results


@pytest.mark.parametrize("entry, named", [
    ({"group_name": "users", "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]}, "users: CAN_MANAGE_RUN"),
    ({"service_principal_name": "app-sp", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False}]}, "app-sp: CAN_VIEW"),
    ({"user_name": "dev@example.invalid", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": False}]},
     "dev@example.invalid: CAN_MANAGE"),
])
def test_anyone_but_you_on_the_jobs_permissions_stops_install(ws, kit, entry, named):
    ws.job_acl_extra = [entry]
    out, results = installed_job(ws, kit)

    assert results["deploy job"] == "DONE" and results["stopped"] == "STOP"
    assert "only you may manage it" in out["rows"][-1]["detail"] and named in out["rows"][-1]["detail"]
    assert not [w for w in ws.writes if w[0] == "run now"]  # never started


def test_an_inherited_permission_isnt_counted(ws, kit):
    ws.job_acl_extra = [{"group_name": "ops", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": True}]}]
    _, results = installed_job(ws, kit)
    assert results["deploy job access"] == "OK" and results["deploy result"] == "OK"


def test_a_refused_reset_stops_install_with_the_errors_class(ws, kit):
    installed_job(ws, kit)
    ws.fail_reset = True
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)
    assert results["stopped"] == "STOP" and "a workspace call failed (PermissionDenied)" in out["rows"][-1]["detail"]
    assert "deploy job" not in results and [w for w in ws.writes if w[0].startswith("job")] == [("job create", 1000)]


def test_holds_takes_the_apis_defaults_and_nothing_less():
    spec = {"a": 1, "b": {"c": [1, {"d": 2}]}}
    assert bootstrap.holds({"a": 1, "x": 0, "b": {"c": [1, {"d": 2, "e": 3}], "y": 1}}, spec)
    assert not bootstrap.holds({"a": 1, "b": {"c": [1]}}, spec) and not bootstrap.holds({"b": {"c": [1, {"d": 2}]}}, spec)
    assert not bootstrap.holds({"a": "1", "b": {"c": [1, {"d": 2}]}}, spec)


def test_the_jobs_sdk_pin_is_the_notebooks():
    text = (OPS / "bootstrap.py").read_text()
    assert re.findall(r"^# MAGIC %pip install -q (databricks-sdk==[0-9.]+)$", text, re.M) == [bootstrap.SDK_PIN]


# install, part two (PR-4b-2): start the Job, or watch the run already going, and show cap-deploy's steps.

def record_for(ws, status, release="f" * 64):
    """cap-deploy's install record at cap-ci's home, which the notebook's kit.yaml names."""
    ws.files[f"/Workspace/Users/{app(ws, 'cap-ci')}/.cap-deploy/install.json"] = json.dumps({
        "environment": "prod", "release": release, "commit": "c" * 40, "status": status, "started_at": "2026-11-23T20:00:00Z",
        "finished_at": "2026-11-23T20:10:00Z" if status == "finished" else None}).encode()


def test_install_starts_the_job_waits_for_its_run_and_shows_cap_deploys_steps(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "finished", kit["anchor"])
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)

    steps = [r["step"] for r in out["rows"]]
    assert steps[steps.index("deploy job access") + 1:] == ["deploy run", "deploy start", "deploy core_plan", "deploy core_deploy",
                                                            "deploy done", "deploy result", "install record", "secret expiry",
                                                            "developer page", "command center runs"]  # M7: no app here yet, INFO
    assert results["deploy run"] == "DONE" and results["deploy result"] == "OK" and results["install record"] == "OK"
    assert out["deploy_run"] == 5000 and out["deploy_result"] == "SUCCESS" and [w for w in ws.writes if w[0] == "run now"] == [("run now", 1000)]
    plan = next(r for r in out["rows"] if r["step"] == "deploy core_plan")
    assert json.loads(plan["detail"])["changes"] == [f"create resources.schemas.s{i}" for i in range(5)] + ["... 2 more"]
    assert "Collecting" not in json.dumps(out["rows"])  # only cap-deploy's own JSON steps
    assert next(r for r in out["rows"] if r["step"] == "install record")["detail"].endswith(f": release {kit['anchor'][:12]}, finished")
    assert ws.clock.waits == [10, 10]  # every 10 s for the first minute


def test_a_run_already_going_is_watched_and_no_second_one_started(ws, kit):
    installed_job(ws, kit)  # a first install: job 1000, run 5000
    ws.job_runs[4000] = {"states": [("RUNNING", None), ("TERMINATED", "SUCCESS")], "logs": DONE_LOGS.replace("RELEASE", kit["anchor"]),
                         "task": 4001}
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}}]
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)

    assert results["deploy run"] == "INFO" and "run 4000 is already RUNNING: watching it, not starting another" in next(
        r for r in out["rows"] if r["step"] == "deploy run")["detail"]
    assert out["deploy_run"] == 4000 and [w for w in ws.writes if w[0] == "run now"] == [("run now", 1000)]  # the first install's only


@pytest.mark.parametrize("listed", [True, False], ids=["runs/list has the parameters", "read from runs/get"])
@pytest.mark.parametrize("state", ["RUNNING", "QUEUED"])
def test_install_stops_rather_than_watch_a_removal(ws, kit, listed, state):
    """PR-2a-7: a run of the Job whose mode is remove isn't the install: install stops, and starts nothing."""
    installed_job(ws, kit)
    params = [{"name": "mode", "default": "bootstrap", "value": "remove"}, {"name": "dry_run", "default": "false"}]
    ws.job_runs[4000] = {"states": [(state, None)], "logs": "", "task": 4001, "params": params}
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": state},
                       **({"job_parameters": params} if listed else {})}]
    runs_before = [w for w in ws.writes if w[0] == "run now"]
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    assert results["stopped"] == "STOP" and f"run 4000 of job 1000 is removing this install ({state})" in out["rows"][-1]["detail"]
    assert [w for w in ws.writes if w[0] == "run now"] == runs_before and "deploy run" not in results


def test_install_stops_on_a_removal_dry_run_and_says_it_is_one(ws, kit):
    installed_job(ws, kit)
    params = [{"name": "mode", "default": "bootstrap", "value": "remove"}, {"name": "dry_run", "default": "false", "value": "true"}]
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}, "job_parameters": params}]
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    detail = out["rows"][-1]["detail"]
    assert results["stopped"] == "STOP" and "is listing what a removal would delete (a dry run) (RUNNING)" in detail
    assert "installs afresh" not in detail


def test_install_watches_a_bootstrap_run_whatever_its_parameters_say(ws, kit):
    installed_job(ws, kit)
    params = [{"name": "mode", "default": "bootstrap"}]  # the default: a bootstrap
    ws.job_runs[4000] = {"states": [("RUNNING", None), ("TERMINATED", "SUCCESS")], "logs": DONE_LOGS.replace("RELEASE", kit["anchor"]),
                         "task": 4001}
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}, "job_parameters": params}]
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    assert results["deploy run"] == "INFO" and out["deploy_run"] == 4000


def test_a_refused_run_shows_cap_deploys_reason_and_stops_install(ws, kit):
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": "\n".join([
        '{"step": "start", "t": 0}', '{"step": "install_record", "t": 1, "status": "started", "written": false}',
        '{"step": "refused", "t": 2, "reason": "/Workspace/Users/x/.cap-deploy/install.json: environment prod\'s install was started by release aaa"}'])}
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "started", kit["anchor"])
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)

    assert results["deploy refused"] == "STOP" and "install was started by release aaa" in next(
        r for r in out["rows"] if r["step"] == "deploy refused")["detail"]
    assert results["deploy result"] == "FIX" and results["install record"] == "OK" and results["stopped"] == "STOP"
    assert "cap-deploy's run 5000 didn't deploy this release" in out["rows"][-1]["detail"]


def test_a_run_that_outlasts_the_watch_stops_install_without_a_second_run(ws, kit):
    ws.next_run = {"states": [("RUNNING", None)], "logs": ""}
    out, results = installed_job(ws, kit)

    assert results["stopped"] == "STOP" and "run 5000 is still RUNNING after 75 min of watching: run install again" in out["rows"][-1]["detail"]
    assert ws.clock.t >= bootstrap.DEPLOY_JOB_TIMEOUT + bootstrap.WATCH_MARGIN and set(ws.clock.waits[6:]) == {30}
    assert [w for w in ws.writes if w[0] == "run now"] == [("run now", 1000)] and "deploy result" not in results


def test_a_successful_run_that_leaves_the_record_started_is_a_fix(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "started", kit["anchor"])
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)

    assert results["deploy result"] == "OK" and results["install record"] == "FIX" and results["stopped"] == "STOP"
    assert "the run succeeded but didn't finish the record" in next(r for r in out["rows"] if r["step"] == "install record")["detail"]


def test_a_reattached_run_of_another_release_and_a_record_of_one_are_fix_rows(ws, kit):
    installed_job(ws, kit)
    old = "e" * 64
    ws.job_runs[4000] = {"states": [("TERMINATED", "SUCCESS")], "task": 4001,
                         "logs": DONE_LOGS.replace("RELEASE", old)}
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "TERMINATING"}}]
    record_for(ws, "finished")  # release ffff...: not this install's
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)

    row = {r["step"]: r for r in out["rows"]}
    assert results["deploy run"] == "INFO" and "already TERMINATING" in row["deploy run"]["detail"]
    assert results["deploy release"] == "FIX" and f"deployed release {old[:12]}, not the one typed here ({kit['anchor'][:12]})" in \
        row["deploy release"]["detail"]
    assert results["install record"] == "FIX" and f"not this install's release {kit['anchor'][:12]}" in row["install record"]["detail"]
    assert results["deploy result"] == "OK" and results["stopped"] == "STOP"  # the run succeeded, but not for this release
    assert "run 4000 didn't deploy this release" in out["rows"][-1]["detail"]


def test_a_record_of_another_release_after_a_good_run_stops_install(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "finished")  # another release's
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)
    assert results["deploy result"] == "OK" and "deploy release" not in results and results["install record"] == "FIX"
    assert results["stopped"] == "STOP" and "the install record isn't this release's, finished" in out["rows"][-1]["detail"]


def test_a_good_run_whose_log_has_no_start_step_stops_install(ws, kit):
    ws.next_run["logs"] = "\n".join(line for line in DONE_LOGS.splitlines() if '"step": "start"' not in line)
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "finished", kit["anchor"])
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)
    assert results["deploy result"] == "OK" and results["deploy release"] == "FIX" and results["stopped"] == "STOP"
    assert "has no start step" in next(r for r in out["rows"] if r["step"] == "deploy release")["detail"]


def test_a_run_going_is_watched_before_one_queued_behind_it(ws, kit):
    installed_job(ws, kit)
    for run_id in (4000, 4002):
        ws.job_runs[run_id] = {"states": [("TERMINATED", "SUCCESS")], "logs": DONE_LOGS.replace("RELEASE", kit["anchor"]),
                               "task": run_id + 1}
    ws.active_runs = [{"run_id": 4002, "job_id": 1000, "start_time": 0, "status": {"state": "WAITING_FOR_RETRY"}},
                      {"run_id": 4000, "job_id": 1000, "start_time": 5, "status": {"state": "RUNNING"}}]
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)
    assert out["deploy_run"] == 4000 and "deploy release" not in results


def test_a_cut_log_says_so(ws, kit):
    ws.next_run["logs"] = DONE_LOGS
    _, results = installed_job(ws, kit)
    assert "deploy log" not in results
    ws.logs_truncated = True
    _, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                     trace_table=INSTALL_TRACE)
    assert results["deploy log"] == "INFO"


def test_a_failed_step_is_a_fix_row_and_an_older_run_state_is_read(ws, kit):
    assert bootstrap.step_row({"step": "core_validate", "t": 1, "ok": False, "rc": 1})[0] == "FIX"
    assert bootstrap.step_row({"step": "core_plan", "ok": True})[0] == "OK"
    assert bootstrap.run_state({"state": {"life_cycle_state": "TERMINATED", "result_state": "SUCCESS"}}) == ("TERMINATED", "SUCCESS")
    assert bootstrap.deploy_steps('not json\n["a list"]\n{"no": "step"}\n{"step": "done"}') == [{"step": "done"}]


def test_a_ci_run_step_that_wasnt_written_is_an_ok_row_so_a_feed_row_never_turns_an_install_into_needs_you():
    """cap-deploy's cap_obs.ci_runs write is best effort (II-7): its warning says ok true, written false. An ok false step is a FIX
    row, and the install's summary would end NEEDS YOU for a feed row nothing an admin does can fix."""
    step = {"step": "ci_run", "t": 1, "ok": True, "written": False, "warning": "the ci_runs rows weren't written (RuntimeError)"}
    result, detail = bootstrap.step_row(step)
    assert result == "OK" and "weren't written" in detail
    assert bootstrap.summary([{"step": "deploy ci_run", "result": result, "detail": detail, "fix": ""}], {"mode": "install"})["status"] == "DONE"


# reopen (PR-4b-3): re-point a started install's record to the release typed here, keeping what it named.

OLD = "a" * 64  # the release an install started with and stopped partway


def partway(ws, kit, record=None) -> str:
    """prepare with nothing left to fix, then what an install of OLD leaves when it stops after core: core's eight schemas, cap-ci's,
    and its record, started. Returns the record's path."""
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    ci = app(ws, "cap-ci")
    ws.extra_schemas[CATALOG] = [(s, ci) for s in bootstrap.KIT_SCHEMAS]
    at = f"/Workspace/Users/{ci}/.cap-deploy/install.json"
    ws.files[at] = install_record(release=OLD) if record is None else record
    return at


def reopen_run(ws, kit, confirm=""):
    return run(ws, mode="reopen", release=kit["anchor"], source=notebook(kit), confirm=confirm, warehouse="wh1",
               trace_table=INSTALL_TRACE)


def imports(ws) -> list:
    return [w for w in ws.writes if w[0] == "workspace import"]


def word(kit) -> str:
    """reopen's confirm word for OLD's record and this release: it names both."""
    return f"reopen {OLD[:12]} to {kit['anchor'][:12]}"


@pytest.mark.parametrize("confirm", [
    "",
    "yes",  # left in the widget by prepare
    f"reopen {OLD[:12]}",  # the old release only
    f"reopen {OLD[:12]} to {'b' * 12}",  # left by another release's preview: this release was never shown
    f"reopen {OLD[:11]} to ",  # cut short
])
def test_reopen_shows_what_it_would_change_and_writes_nothing_without_its_word(ws, kit, confirm):
    at = partway(ws, kit)
    before, writes = ws.files[at], len(ws.writes)
    out, results = reopen_run(ws, kit, confirm)

    row = next(r for r in out["rows"] if r["step"] == "reopen")
    assert results["reopen"] == "TODO" and "stopped" not in results and out["preflight"]["3"] == "OK"
    assert row["detail"].startswith(f"{at}: release {OLD[:12]} (commit {'c' * 12}), started 2026-11-23T18:41:09Z. reopen would make it "
                                    f"release {kit['anchor'][:12]} (commit {kit['commit'][:12]}), still started")
    assert f"reopened_from with your name ({ADMIN})" in row["detail"] and f"type {word(kit)} in confirm" in row["fix"]
    assert "this release doesn't change plans as skip" in row["fix"] and "any other release once evals' Jobs exist" in row["fix"]
    assert "remove mode clears the install, run with the release the record names" in row["fix"] and "can't be cleared" not in row["fix"]
    assert ws.files[at] == before and ws.writes[writes:] == []


@pytest.mark.parametrize("marker", ["absent", None, "2026-11-24T08:00:00Z"])
def test_reopen_says_when_remove_mode_can_clear_an_older_record(ws, kit, marker):
    """A record older than terraform_apply_started_at stays without it when re-pointed, so remove mode stops on a missing state until
    install's first apply marks it: the preview says so, and only for such a record."""
    record = json.loads(install_record(release=OLD))
    at = partway(ws, kit, json.dumps(record if marker == "absent" else {**record, bootstrap.TF_APPLY: marker}).encode())
    before = ws.files[at]
    out, results = reopen_run(ws, kit)

    row = next(r for r in out["rows"] if r["step"] == "reopen")
    limit = "Not before Terraform has applied, though: this record is older than terraform_apply_started_at"
    assert results["reopen"] == "TODO" and (limit in row["fix"]) == (marker == "absent") and ws.files[at] == before
    assert ("a removal stops on the missing state" in row["fix"]) == (marker == "absent")


def test_reopen_re_points_a_started_install_and_keeps_what_it_named(ws, kit):
    at = partway(ws, kit)
    before = json.loads(ws.files[at])
    out, results = reopen_run(ws, kit, word(kit))

    after = json.loads(ws.files[at])
    entry = {"release": OLD, "commit": "c" * 40, "at": "2026-11-22T12:00:00Z", "by": ADMIN}
    assert results["reopen"] == "DONE" and "stopped" not in results and imports(ws) == [("workspace import", at)]
    assert after == {**before, "release": kit["anchor"], "commit": kit["commit"], "reopened_from": [entry]}
    assert after["status"] == "started" and after["started_at"] == before["started_at"] and after["finished_at"] is None
    assert ws.files[at].decode() == json.dumps(after, indent=2, sort_keys=True) + "\n"  # cap-deploy's own layout
    assert out["reopened"] == {"record": at, "from": OLD, "to": kit["anchor"]}

    out, _ = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    assert out["preflight"]["3"] == "OK"  # the record never went away, so core's schemas are still this install's
    out, results = reopen_run(ws, kit, word(kit))
    assert results["stopped"] == "STOP" and "already names this release, started: run install" in out["rows"][-1]["detail"]
    assert len(imports(ws)) == 1


def test_a_second_reopen_appends_to_what_the_first_one_recorded(ws, kit):
    first = {"release": "d" * 64, "commit": "e" * 40, "at": "2026-11-21T00:00:00Z", "by": "someone@example.invalid"}
    at = partway(ws, kit, json.dumps({**json.loads(install_record(release=OLD)), "reopened_from": [first]}).encode())
    _, results = reopen_run(ws, kit, word(kit))

    history = json.loads(ws.files[at])["reopened_from"]
    assert results["reopen"] == "DONE" and history[0] == first and [h["release"] for h in history] == ["d" * 64, OLD]


@pytest.mark.parametrize("case, message", [
    ("finished", f"the install by release {OLD[:12]} (commit cccccccccccc) is finished. reopen re-points only a started install. A "
                 "new release on a finished one goes through apply mode, which isn't built yet, or cap-deploy's remove mode first, run "
                 f"with this install's own release {OLD[:12]}"),
    ("this release", "already names this release, started: run install to continue it"),
    ("no record", "there's none to re-point. Run install, which starts one"),
    ("another environment", "is environment dev's install record, not prod's: reopen won't write over it"),
    ("unreadable", "can't be read (PermissionDenied): reopen won't write over it"),
    ("extra field", "is not an install record cap-deploy reads: reopen won't write over it"),
    ("empty history", "is not an install record cap-deploy reads: reopen won't write over it"),
    ("jobs refused", "cap-deploy-prod's runs can't be listed as you (PermissionDenied), so a run going can't be ruled out"),
    ("a run going", "run 4000 of cap-deploy-prod (job 1000) is RUNNING: wait for it to end, then run reopen again"),
    ("not prepared", "reopen needs everything prepare makes, in place: run the recovery notebook's prepare, and fix what it shows. Not ready: store (TODO)"),
    ("refused write", "can't be written as you (PermissionDenied)"),
    ("garbled write", "doesn't read back as reopen wrote it"),
])
def test_reopen_refuses_what_it_shouldnt_re_point(ws, kit, case, message):
    good = json.loads(install_record(release=OLD))
    record = {"finished": install_record(release=OLD, status="finished"), "this release": install_record(release=kit["anchor"]),
              "another environment": install_record(release=OLD, env="dev"),
              "extra field": json.dumps({**good, "note": "x"}).encode(),
              "empty history": json.dumps({**good, "reopened_from": []}).encode()}.get(case)
    at = partway(ws, kit, record)
    if case in ("no record", "another environment", "unreadable"):  # no schemas: with core's, check 3 counts them and stops it first
        ws.extra_schemas[CATALOG] = []
        if case == "no record":
            del ws.files[at]
        if case == "unreadable":
            ws.refused.add("workspace")
    if case == "a run going":
        ws.deploy_jobs[1000] = {"job_id": 1000, "creator_user_name": ADMIN, "settings": {"name": "cap-deploy-prod"}}
        ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}}]
    if case == "not prepared":
        shutil.rmtree(inbox(ws) / kit["anchor"])  # this release isn't stored, so install couldn't run it
    if case == "refused write":
        ws.refused.add("workspace write")
    if case == "garbled write":
        ws.garble_import = True
    if case == "jobs refused":
        ws.fail_jobs_list = True
    before = ws.files.get(at)
    out, results = reopen_run(ws, kit, word(kit))

    assert results["stopped"] == "STOP" and message in out["rows"][-1]["detail"] and "reopen" not in results
    assert "response body" not in json.dumps(out)
    assert ("Run install, which starts one" in out["rows"][-1]["detail"]) is (case == "no record")
    if case != "garbled write":
        assert ws.files.get(at) == before and imports(ws) == []


def test_a_record_that_changes_before_the_write_stops_reopen(ws, kit):
    at = partway(ws, kit)
    calls, real = [], ws.export_file
    ws.workspace = SimpleNamespace(export=lambda path, format=None: calls.append(path) or real(path, format), import_=ws.import_file)
    reopen_run(ws, kit)  # the preview: every read a run makes before the one just ahead of the write
    seen = calls.count(at)

    def changing(path, format=None):
        calls.append(path)
        if path == at and calls.count(at) == seen + 1:  # another writer, between reopen's read and its write
            ws.files[at] = install_record(release="d" * 64)
        return real(path, format)

    calls.clear()
    ws.workspace = SimpleNamespace(export=changing, import_=ws.import_file)
    out, results = reopen_run(ws, kit, word(kit))

    assert results["stopped"] == "STOP" and "changed while reopen read it: run reopen again" in out["rows"][-1]["detail"]
    assert imports(ws) == [] and json.loads(ws.files[at])["release"] == "d" * 64


def test_cap_deploy_reads_what_reopen_writes_and_goes_on_with_the_new_release_only(ws, kit):
    at = partway(ws, kit)
    reopen_run(ws, kit, word(kit))
    deploy = kit["deploy"]
    client = SimpleNamespace(workspace=SimpleNamespace(export=ws.export_file))
    folder = at.removesuffix("/" + bootstrap.INSTALL_RECORD)

    assert deploy.read_record(client, at) == json.loads(ws.files[at])
    assert deploy.install_record(client, folder, "prod", kit["anchor"], kit["commit"]) == at
    with pytest.raises(SystemExit, match=f"started by release {kit['anchor']}"):
        deploy.install_record(client, folder, "prod", OLD, "c" * 40)


def test_reopen_writes_the_record_cap_deploy_reads(kit):
    deploy = kit["deploy"]
    assert bootstrap.INSTALL_RECORD_FIELDS == deploy.RECORD_FIELDS
    assert (bootstrap.REOPENED, bootstrap.REOPEN_ENTRY) == (deploy.REOPENED, deploy.REOPEN_ENTRY)
    assert bootstrap.TF_APPLY == deploy.TF_APPLY and deploy.RECORD_OPTIONAL == {
        bootstrap.REOPENED, bootstrap.TF_APPLY, bootstrap.INPUTS_DIGEST, bootstrap.TABLE_PIN, bootstrap.APPLIED_CHANGE, bootstrap.APPLIED_AT,
        bootstrap.ADMIN_CODE}
    assert (bootstrap.TABLE_PIN, bootstrap.APPLIED_CHANGE, bootstrap.APPLIED_AT, bootstrap.ADMIN_CODE) == (
        deploy.TABLE_PIN, deploy.APPLIED_CHANGE, deploy.APPLIED_AT, deploy.ADMIN_CODE)
    assert bootstrap.CHANGE_ID.pattern == deploy.changes.CHANGE_ID.pattern and bootstrap.UC_TABLE_ID.pattern == deploy.TABLE_ID.pattern
    assert "reopen" in bootstrap.MODES


def test_reopen_re_points_a_started_install_whose_record_pins_the_approvals_table(ws, kit):
    """A bootstrap pins the table right after its Terraform stage (PR-2b-3a), so a partial install that got past it has a pinned,
    started record: reopen still re-points it, and keeps the pin."""
    pin = "0a0b0c0d-1111-4222-8333-444455556666"
    at = partway(ws, kit, record=install_record(release=OLD, extra={bootstrap.TABLE_PIN: pin}))
    out, results = reopen_run(ws, kit, word(kit))
    assert results["reopen"] == "DONE", out["rows"]
    after = json.loads(ws.files[at])
    assert after["release"] == kit["anchor"] and after[bootstrap.TABLE_PIN] == pin


def test_a_record_reopen_would_write_that_cap_deploy_wouldnt_read_isnt_written(ws, kit):
    """A user with no name (the SDK's User.user_name is optional): the history entry's by wouldn't be text."""
    at = partway(ws, kit)
    out, _ = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    before = ws.files[at]
    with pytest.raises(bootstrap.Stop, match="wouldn't be one cap-deploy reads, so nothing was written"):
        bootstrap.reopen(ws, SimpleNamespace(user_name=None), "prod", inbox(ws), word(kit), [], out, NOW)
    assert ws.files[at] == before and imports(ws) == []


ENTRY = {"release": OLD, "commit": "c" * 40, "at": "2026-11-24T06:00:00Z", "by": ADMIN}


@pytest.mark.parametrize("change", [
    {},
    {"reopened_from": [ENTRY]},
    {"reopened_from": [ENTRY, {**ENTRY, "release": "d" * 64}]},
    {"note": "x"},
    {"reopened_from": []},
    {"reopened_from": ENTRY},
    {"reopened_from": [{k: v for k, v in ENTRY.items() if k != "by"}]},
    {"reopened_from": [{**ENTRY, "why": "x"}]},
    {"reopened_from": [{**ENTRY, "at": 1}]},
    {"reopened_from": [{**ENTRY, "by": None}]},
    {"reopened_from": ["a string"]},
    {"status": "bogus"},
    {"terraform_apply_started_at": None},
    {"terraform_apply_started_at": "2026-11-24T08:00:00Z"},
    {"terraform_apply_started_at": 1},
    {"terraform_apply_started_at": ""},
    {"commit": 1},  # the one difference, on purpose: reopen shows the commit's first 12 characters, so it must be text
])
def test_the_notebook_and_cap_deploy_agree_on_which_records_cap_deploy_reads(kit, change):
    """The notebook's check equals cap-deploy's read_record, except that it also wants the commit as text."""
    record = {**json.loads(install_record(release=OLD)), **change}
    files = {"/r": json.dumps(record).encode()}
    client = SimpleNamespace(workspace=SimpleNamespace(export=lambda path, format=None: SimpleNamespace(
        content=base64.b64encode(files[path]).decode())))
    try:
        kit["deploy"].read_record(client, "/r")
        cap_deploy_reads = True
    except SystemExit:
        cap_deploy_reads = False
    assert bootstrap.cap_deploys_record(record) is (cap_deploy_reads and isinstance(record["commit"], str))


@pytest.mark.parametrize("marker", [None, "2026-11-24T08:00:00Z"])
def test_reopen_keeps_cap_deploys_terraform_marker(ws, kit, marker):
    """reopen re-points a record and keeps terraform_apply_started_at as it was: a time must never become null, or a removal would
    take a lost state for one never written."""
    at = partway(ws, kit, json.dumps({**json.loads(install_record(release=OLD)), "terraform_apply_started_at": marker}).encode())
    _, results = reopen_run(ws, kit, word(kit))
    after = json.loads(ws.files[at])
    assert results["reopen"] == "DONE" and "terraform_apply_started_at" in after and after["terraform_apply_started_at"] == marker


# PR-4b-4: the notebook's remove mode, through cap-deploy-<env> (PR-2a-7).

def installed_for_removal(ws, kit):
    """This release installed through the notebook's Job (job 1000), and its record finished."""
    installed_job(ws, kit)
    record_for(ws, "finished", kit["anchor"])


def remove_run(ws, kit, confirm=""):
    return run(ws, mode="remove", release=kit["anchor"], source=notebook(kit), confirm=confirm, warehouse="wh1", trace_table=INSTALL_TRACE)


def the_word(out) -> str:
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "remove" and r["result"] == "TODO")
    return re.search(r"type `([^`]+)` in confirm", detail)[1]


RECORD = "/.cap-deploy/install.json"


def test_install_starts_its_run_as_a_bootstrap_explicitly(ws, kit):
    installed_job(ws, kit)
    assert ws.run_now_params == [bootstrap.BOOTSTRAP_RUN]


# ---- the nightly drift check: the Job's schedule, shipped paused, and its mode default ----

def test_a_reset_keeps_the_admins_choice_for_the_nightly_check(ws, kit):
    installed_job(ws, kit)
    ws.deploy_jobs[1000]["settings"]["schedule"]["pause_status"] = "UNPAUSED"  # resumed on the Job's page
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1",
                       trace_table=INSTALL_TRACE)
    assert ws.deploy_jobs[1000]["settings"]["schedule"]["pause_status"] == "UNPAUSED"
    assert "nightly drift check is on, daily at 03:30 UTC" in next(r["detail"] for r in out["rows"] if r["step"] == "deploy job")


def test_a_job_from_before_the_check_gets_it_paused(ws, kit):
    installed_job(ws, kit)
    del ws.deploy_jobs[1000]["settings"]["schedule"]  # a Job an earlier release made
    out, _ = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1", trace_table=INSTALL_TRACE)
    assert ws.deploy_jobs[1000]["settings"]["schedule"]["pause_status"] == "PAUSED"
    assert "nightly drift check is off (paused)" in next(r["detail"] for r in out["rows"] if r["step"] == "deploy job")


def test_install_queues_behind_a_drift_check_instead_of_watching_it(ws, kit):
    """A drift check only plans: install must start its own bootstrap run (which queues behind it), never take the check for itself."""
    installed_job(ws, kit)
    params = [{"name": "mode", "default": "drift-check"}]  # a scheduled run takes the defaults
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}, "job_parameters": params}]
    before = len(ws.run_now_params)
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE)
    assert ws.run_now_params[before:] == [bootstrap.BOOTSTRAP_RUN] and out["deploy_run"] != 4000
    assert any(r["step"] == "deploy run" and "nightly drift check" in r["detail"] for r in out["rows"])


def test_the_removal_pauses_the_nightly_check_before_its_run(ws, kit):
    installed_for_removal(ws, kit)
    ws.deploy_jobs[1000]["settings"]["schedule"]["pause_status"] = "UNPAUSED"
    out, _ = remove_run(ws, kit)
    assert ws.deploy_jobs[1000]["settings"]["schedule"]["pause_status"] == "UNPAUSED"  # a dry run removes nothing, and pauses nothing
    out, results = remove_run(ws, kit, the_word(out))
    assert ws.deploy_jobs[1000]["settings"]["schedule"]["pause_status"] == "PAUSED" and results["nightly check"] == "DONE"
    writes = [w[0] for w in ws.writes]
    assert writes.index("job update") < len(writes) - 1 - writes[::-1].index("run now")  # paused before the removal's run


def test_repin_and_the_other_writes_dont_wait_on_a_drift_check(ws, kit):
    """idle() (approve, apply, upgrade, approvals-table, repin) lets a running drift check be: it only plans, and the next run queues behind
    it; anything else going still stops them."""
    at, _ = changed(ws, kit)
    ws.approvals_table_id = "ffffffff-1111-4222-8333-444455556666"
    job_id = next(iter(ws.deploy_jobs))
    ws.active_runs = [{"run_id": 77, "job_id": job_id, "status": {"state": "RUNNING"}, "job_parameters": [{"name": "mode", "default": "drift-check"}]}]
    out, results = repin_run(ws, kit, f"repin prod {PIN[:12]} to ffffffff-111")
    assert "run 77 of cap-deploy-prod is" not in json.dumps(out["rows"])


def test_a_removal_queues_behind_a_drift_check_instead_of_stopping(ws, kit):
    installed_for_removal(ws, kit)
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"},
                       "job_parameters": [{"name": "mode", "default": "drift-check"}]}]
    runs = list(ws.run_now_params)
    out, results = remove_run(ws, kit)
    assert "stopped" not in results and ws.run_now_params == runs + [bootstrap.REMOVE_DRY]


def test_every_run_the_notebook_starts_names_its_mode():
    """The Job's mode defaults to drift-check (the schedule's), so a run started without a mode would only plan: every start_run passes
    one of these, and each names a mode that isn't drift-check."""
    import inspect

    source = inspect.getsource(bootstrap)
    calls = re.findall(r"start_run\(client, job_id, ([^,]+),", source)
    allowed = {"BOOTSTRAP_RUN", "REMOVE_GO", "REMOVE_DRY", "plan_run_params(change_id)", "apply_run_params(change_id", "dict(TABLE_RUN)"}
    assert calls and {c.strip() for c in calls} <= allowed, calls
    for params in (bootstrap.BOOTSTRAP_RUN, bootstrap.REMOVE_GO, bootstrap.REMOVE_DRY, bootstrap.plan_run_params("c"),
                   bootstrap.apply_run_params("c", "1"), bootstrap.TABLE_RUN):
        assert params.get("mode") in ("bootstrap", "remove", "plan", "apply", "approvals-table"), params


def test_no_doc_starts_cap_deploy_without_a_mode():
    """The docs' and the kit-admin skill's commands: a run-now of cap-deploy-<env> must name its mode, or it runs the drift check."""
    paths = [REPO / "README.md", *sorted((REPO / "docs").glob("*.md")), *sorted((REPO / ".agents/skills/kit-admin").glob("*.md"))]
    for path in paths:
        for n, line in enumerate(path.read_text().splitlines(), 1):
            if "cap-deploy" in line and "run-now" in line:
                assert '"mode"' in line or "mode:" in line, f"{path.name}:{n}: a run-now of cap-deploy without a mode"


def test_remove_runs_a_dry_run_first_and_gives_a_word_naming_it(ws, kit):
    installed_for_removal(ws, kit)
    out, results = remove_run(ws, kit)
    run_id = out["deploy_run"]
    assert ws.run_now_params[-1] == bootstrap.REMOVE_DRY and results["remove"] == "TODO" and "stopped" not in results
    assert the_word(out) == f"remove prod {kit['anchor'][:12]} after dry run {run_id}"
    assert any(f.endswith(RECORD) for f in ws.files) and "deploy core_plan" in results  # nothing deleted; cap-deploy's steps shown


def test_the_word_removes_the_install_and_says_what_stays(ws, kit):
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    out, results = remove_run(ws, kit, the_word(out))
    assert ws.run_now_params[-1] == bootstrap.REMOVE_GO and results["remove"] == "DONE" and "stopped" not in results
    assert not any(f.endswith(RECORD) for f in ws.files) and results["remove leaves"] == "INFO"
    assert "no DELETE" in next(r["detail"] for r in out["rows"] if r["step"] == "remove leaves")


@pytest.mark.parametrize("stale", ["yes", "older dry run", "another env", "another release"])
def test_a_yes_or_a_word_for_another_dry_run_removes_nothing(ws, kit, stale):
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    first = the_word(out)
    if stale == "older dry run":
        remove_run(ws, kit)  # a second dry run retires the first word
    typed = {"yes": "yes", "older dry run": first, "another env": first.replace("remove prod ", "remove staging "),
             "another release": first.replace(kit["anchor"][:12], "f" * 12)}[stale]
    out, results = remove_run(ws, kit, typed)
    assert bootstrap.REMOVE_GO not in ws.run_now_params and ws.run_now_params[-1] == bootstrap.REMOVE_DRY
    assert any(f.endswith(RECORD) for f in ws.files) and results["confirm"] == "TODO" and results["remove"] == "TODO"
    assert (f"run {out['deploy_run'] - 2} has run since" in next(r["detail"] for r in out["rows"] if r["step"] == "confirm")) == (
        stale == "older dry run")


def test_a_dry_run_older_than_a_day_stands_for_nothing(ws, kit):
    installed_for_removal(ws, kit)
    ws.now_ms -= 25 * 3600 * 1000
    out, _ = remove_run(ws, kit)
    out, results = remove_run(ws, kit, the_word(out))
    assert bootstrap.REMOVE_GO not in ws.run_now_params and "ended more than 24 h ago" in next(
        r["detail"] for r in out["rows"] if r["step"] == "confirm")


def test_a_failed_dry_run_gives_no_word(ws, kit):
    installed_for_removal(ws, kit)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": DONE_LOGS}
    out, results = remove_run(ws, kit)
    assert results["stopped"] == "STOP" and "didn't succeed" in out["rows"][-1]["detail"] and "remove" not in results


def test_a_failed_removal_stops_and_says_so(ws, kit):
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": DONE_LOGS}
    out, results = remove_run(ws, kit, the_word(out))
    assert results["stopped"] == "STOP" and "the removal" in out["rows"][-1]["detail"] and "didn't succeed" in out["rows"][-1]["detail"]


def test_remove_reattaches_to_a_removal_going(ws, kit):
    installed_for_removal(ws, kit)
    params = [{"name": k, "value": v} for k, v in bootstrap.REMOVE_GO.items()]
    ws.job_runs[4000] = {"states": [("RUNNING", None), ("TERMINATED", "SUCCESS")], "logs": DONE_LOGS.replace("RELEASE", kit["anchor"]),
                         "task": 4001, "params": params}
    ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}, "job_parameters": params}]
    runs = list(ws.run_now_params)

    def removed_meanwhile(_s):  # the removal deletes the record last, while the notebook watches
        for f in [f for f in ws.files if f.endswith(RECORD)]:
            del ws.files[f]
    ws.clock.on_sleep = removed_meanwhile
    out, results = remove_run(ws, kit)
    assert ws.run_now_params == runs and out["deploy_run"] == 4000 and results["remove"] == "DONE"


@pytest.mark.parametrize("gate, says", [
    ("no record", "nothing to remove: no install record at"),
    ("another release's record", "the install is release ffffffffffff: run remove with its anchor"),
    ("the Job names another release", "runs release ffffffffffff, and the install is release"),
    ("another run going", "run 4000 of cap-deploy-prod is RUNNING: wait for it to end"),
])
def test_remove_stops_before_any_run(ws, kit, gate, says):
    installed_for_removal(ws, kit)
    if gate == "no record":
        for f in [f for f in ws.files if f.endswith(RECORD)]:
            del ws.files[f]
    elif gate == "another release's record":
        record_for(ws, "finished", "f" * 64)
    elif gate == "the Job names another release":
        params = ws.deploy_jobs[1000]["settings"]["tasks"][0]["python_wheel_task"]["parameters"]
        params[params.index("--release") + 1] = "f" * 64
    else:
        ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"},
                           "job_parameters": [{"name": "mode", "value": "bootstrap"}]}]
    runs = list(ws.run_now_params)
    out, results = remove_run(ws, kit)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"] and ws.run_now_params == runs


def test_a_run_queued_while_a_removal_ran_is_a_fix_row():
    assert bootstrap.step_row({"step": "queued_after", "t": 1, "runs": [6161], "reason": "queued"})[0] == "FIX"


def test_a_word_naming_a_failed_dry_run_removes_nothing(ws, kit):
    installed_for_removal(ws, kit)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": DONE_LOGS}
    out, _ = remove_run(ws, kit)
    failed = out["deploy_run"]
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "SUCCESS")], "logs": DONE_LOGS}
    out, results = remove_run(ws, kit, bootstrap.remove_word("prod", kit["anchor"], failed))  # typed by hand: no row gave it
    assert bootstrap.REMOVE_GO not in ws.run_now_params and f"run {failed} is TERMINATED, RUN_EXECUTION_ERROR" in next(
        r["detail"] for r in out["rows"] if r["step"] == "confirm")


def test_a_word_naming_a_run_that_wasnt_a_removal_dry_run_removes_nothing(ws, kit):
    installed_for_removal(ws, kit)  # the Job's latest run is the install's: a bootstrap
    out, results = remove_run(ws, kit, bootstrap.remove_word("prod", kit["anchor"], 5000))
    assert bootstrap.REMOVE_GO not in ws.run_now_params and "run 5000 wasn't a removal's dry run" in next(
        r["detail"] for r in out["rows"] if r["step"] == "confirm")


def test_a_removal_that_leaves_the_record_stops(ws, kit):
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    ws.removal_keeps_record = True
    out, results = remove_run(ws, kit, the_word(out))
    assert results["stopped"] == "STOP" and "still reads as a record" in out["rows"][-1]["detail"] and "remove leaves" not in results


def test_remove_isnt_held_up_by_a_fix_a_removal_doesnt_need(ws, kit):
    """The verifier's and plan keeper's case: a FIX that install refuses and remove only lists. It was a trace table left out of the
    widget; since release J that's read from the stored kit.yaml, so it's a preview that went off now (pre-flight check 2)."""
    installed_for_removal(ws, kit)
    ws.previews["agent_monitoring"] = False
    out, results = run(ws, mode="remove", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table="")
    assert ws.run_now_params[-1] == bootstrap.REMOVE_DRY and results["remove gate"] == "INFO" and "stopped" not in results
    assert "not needed for a removal" in next(r["detail"] for r in out["rows"] if r["step"] == "remove gate")


def test_remove_needs_the_release_stored(ws, kit):
    installed_for_removal(ws, kit)
    for f in [f for f in ws.files if f"/{kit['anchor']}/" in f]:
        del ws.files[f]
    stored = [p for p in (inbox(ws) / kit["anchor"]).iterdir()] if (inbox(ws) / kit["anchor"]).exists() else []
    for p_ in stored:
        p_.unlink()
    runs = list(ws.run_now_params)
    out, results = remove_run(ws, kit)
    assert results["stopped"] == "STOP" and "remove needs this release checked and stored" in out["rows"][-1]["detail"]
    assert ws.run_now_params == runs


def test_a_removal_that_ended_while_the_notebook_was_away_is_shown(ws, kit):
    """v4, PR-4b-4's proof: the notebook's watch was cancelled, cap-deploy's removal ended and deleted the record before remove ran
    again. remove shows that run and what stays, rather than "nothing to remove"."""
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    ws.clock.on_sleep = lambda _s: (_ for _ in ()).throw(KeyboardInterrupt())  # the notebook stops while it watches
    with pytest.raises(KeyboardInterrupt):
        remove_run(ws, kit, the_word(out))
    ws.clock.on_sleep = None
    removal = max(ws.job_runs)
    ws.job_runs[removal]["states"] = [("TERMINATED", "SUCCESS")]  # it ended meanwhile, and deleted the record
    ws.job_runs[removal]["start"] = ws.job_runs[removal]["end"] - 91_000
    assert not any(f.endswith(RECORD) for f in ws.files)
    runs = list(ws.run_now_params)
    out, results = remove_run(ws, kit)
    assert ws.run_now_params == runs and out["deploy_run"] == removal and results["remove"] == "DONE"
    assert results["remove leaves"] == "INFO" and f"run {removal}, the Job's latest, was the removal of this install" in next(
        r["detail"] for r in out["rows"] if r["step"] == "deploy run")
    assert f"run {removal}: SUCCESS, in 91 s" in next(r["detail"] for r in out["rows"] if r["step"] == "deploy result")  # not the watch's 0 s


@pytest.mark.parametrize("watched", [True, False])
def test_a_removal_that_failed_after_deleting_the_record_never_asks_for_a_dry_run(ws, kit, watched):
    """The verifier's case: cap-deploy deletes the record last, so a removal that failed after that (its read-back, say) left nothing
    for remove to run, and a dry run can't start without a record. Whether the notebook watched it or finds it later, it says so,
    shows no DONE and no "remove leaves", and starts nothing."""
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": DONE_LOGS.replace(
        '{"step": "done"', '{"step": "install_record", "t": 2.5, "ok": false, "path": "p", "removed": true}\n{"step": "done"')}
    ws.removal_fails_after_record = True
    out, results = remove_run(ws, kit, the_word(out))
    failed = max(ws.job_runs)
    assert ws.run_now_params[-1] == bootstrap.REMOVE_GO and not any(f.endswith(RECORD) for f in ws.files)
    if not watched:  # the next remove finds the ended run
        runs = list(ws.run_now_params)
        out, results = remove_run(ws, kit)
        assert ws.run_now_params == runs and out["deploy_run"] == failed
    detail = out["rows"][-1]["detail"]
    assert results["stopped"] == "STOP" and f"the removal {failed} ended RUN_EXECUTION_ERROR after it had deleted" in detail
    assert "dry run" not in detail and "remove" not in results and "remove leaves" not in results


def test_a_failed_removal_whose_record_went_another_way_doesnt_claim_it_deleted_it(ws, kit):
    """The verifier's leftover: a removal failed in a stage, leaving the record, which was then deleted by hand. The next remove finds
    that run but doesn't say it deleted the record, and still asks for no dry run."""
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": DONE_LOGS}
    remove_run(ws, kit, the_word(out))
    failed = max(ws.job_runs)
    for f in [f for f in ws.files if f.endswith(RECORD)]:
        del ws.files[f]
    runs = list(ws.run_now_params)
    out, results = remove_run(ws, kit)
    detail = out["rows"][-1]["detail"]
    assert results["stopped"] == "STOP" and out["deploy_run"] == failed and ws.run_now_params == runs
    assert "but its steps don't show this run deleting it" in detail and "had deleted" not in detail and "dry run" not in detail


def test_a_removal_that_failed_with_its_record_left_asks_for_a_dry_run(ws, kit):
    """The usual failure, in a stage, before the record goes: remove again with a dry run first."""
    installed_for_removal(ws, kit)
    out, _ = remove_run(ws, kit)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": DONE_LOGS}
    out, results = remove_run(ws, kit, the_word(out))
    assert any(f.endswith(RECORD) for f in ws.files) and "a dry run first" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("latest", ["a dry run", "another release's removal", "a bootstrap", "a removal with no start step",
                                    "a removal, with two Jobs"])
def test_no_record_and_no_removal_of_this_release_is_nothing_to_remove(ws, kit, latest):
    installed_for_removal(ws, kit)
    if latest == "a dry run":
        remove_run(ws, kit)
    elif latest != "a bootstrap":
        remove_run(ws, kit)  # a dry run, then made a removal of this release (or another's, or with no start step)
        last = ws.job_runs[max(ws.job_runs)]
        last["params"] = [{"name": k, "value": v} for k, v in bootstrap.REMOVE_GO.items()]
        if latest == "another release's removal":
            last["logs"] = DONE_LOGS.replace("RELEASE", "f" * 64)
        elif latest == "a removal with no start step":
            last["logs"] = "\n".join(line for line in last["logs"].splitlines() if '"step": "start"' not in line)
            assert last["logs"] and '"start"' not in last["logs"]
        elif latest == "a removal, with two Jobs":
            ws.deploy_jobs[1001] = {**json.loads(json.dumps(ws.deploy_jobs[1000])), "job_id": 1001}
    for f in [f for f in ws.files if f.endswith(RECORD)]:
        del ws.files[f]
    runs = list(ws.run_now_params)
    out, results = remove_run(ws, kit)
    assert results["stopped"] == "STOP" and "nothing to remove: no install record at" in out["rows"][-1]["detail"]
    assert "deploy run" not in results and ws.run_now_params == runs


def test_an_unreadable_record_isnt_taken_for_an_ended_removal(ws, kit):
    """With the record there but unreadable, the Job's latest run being this release's removal shows nothing: install_of's reason stops
    the run."""
    installed_for_removal(ws, kit)
    remove_run(ws, kit)
    ws.job_runs[max(ws.job_runs)]["params"] = [{"name": k, "value": v} for k, v in bootstrap.REMOVE_GO.items()]
    for f in [f for f in ws.files if f.endswith(RECORD)]:
        ws.files[f] = b"not json"
    out, results = remove_run(ws, kit)
    assert results["stopped"] == "STOP" and "deploy run" not in results and "nothing to remove" not in out["rows"][-1]["detail"]


# PR-2b-3b: approve, apply, approvals-table and repin.

CHG, BASE_REL, BASE_IN, TREE_IN = "chg-1", "a" * 64, "b" * 64, "d" * 64
PIN = "0a0b0c0d-1111-4222-8333-444455556666"


def changed(ws, kit, tree_release=None, base_release=BASE_REL, **pairs):
    """An install, finished and pinned, of base_release (an upgrade by default), and a drafted change set moving it; the next run's
    log is a plan run of it whose envelope the release's own envelope.py wrote."""
    import cap_kit_ops.envelope as envelope

    installed_job(ws, kit)
    at = f"/Workspace/Users/{app(ws, 'cap-ci')}/.cap-deploy/install.json"
    ws.files[at] = json.dumps({"environment": "prod", "release": base_release, "commit": "c" * 40, "status": "finished",
                               "started_at": "2026-11-21T20:00:00Z", "finished_at": "2026-11-21T20:10:00Z", "approvals_table_id": PIN}).encode()
    tree = tree_release or kit["anchor"]
    folder = ws.root / CATALOG / "cap_ops" / "changes" / CHG
    folder.mkdir(parents=True)
    (folder / "change.json").write_text(json.dumps({"format": 1, "id": CHG, "env": "prod", "base": {"release": base_release, "inputs": BASE_IN},
                                                    "tree": {"release": tree, "inputs": TREE_IN}, "files": []}))
    stages = {s: [] for s in envelope.STAGES}
    stages.update({"core": [("resources.jobs.j", "update")], "terraform": [("databricks_grant.g", "delete")]}, **pairs)
    step_ = envelope.envelope(tree, (base_release, BASE_IN), (tree, TREE_IN), stages)
    ws.next_run["logs"] = "\n".join([
        json.dumps({"step": "start", "t": 0.0, "release": "RELEASE", "env": "prod", "mode": "plan"}),
        json.dumps({"step": "change", "t": 1.0, "id": CHG, "diff": ["modify config/prod/client.json [developer pins changed]"]}),
        json.dumps({"step": "envelope", "t": 9.0, **step_}),
        json.dumps({"step": "done", "t": 9.5, "ok": True}), ""])
    return at, step_


def approve_run(ws, kit, confirm="", **widgets):
    return run(ws, mode="approve", release=kit["anchor"], source=notebook(kit), change=CHG, confirm=confirm, warehouse="wh1",
               trace_table=INSTALL_TRACE, **widgets)


def approve_word_of(out) -> str:
    detail = next(r["fix"] for r in out["rows"] if r["step"] == "approve" and r["result"] == "TODO")
    return re.search(r"type (approve \S+ \S+ after plan run \d+) in confirm", detail)[1]


def test_approve_plans_the_change_shows_its_envelope_and_gives_a_word(ws, kit):
    at, step_ = changed(ws, kit)
    out, results = approve_run(ws, kit)
    assert results["approve"] == "TODO", out["rows"]
    params = ws.run_now_params[-1]
    assert params == {"mode": "plan", "dry_run": "false", "discard_history": "false", "change": CHG, "plan_run": ""}
    word = approve_word_of(out)
    plan_run = max(ws.job_runs)  # the run approve started
    assert word == f"approve {CHG} {step_['sha256'][:12]} after plan run {plan_run}"
    rows = {r["step"]: r["detail"] for r in out["rows"]}
    assert json.loads(rows["envelope core"]) == {"changes": {"update": 1}} and "envelope core deletes and replaces" not in rows
    assert json.loads(rows["envelope terraform"]) == {"changes": {"delete": 1}}
    assert json.loads(rows["envelope terraform deletes and replaces"]) == {"deletes_and_replaces": ["delete databricks_grant.g"]}
    todo = next(r for r in out["rows"] if r["step"] == "approve")
    assert "developer pins changed" in todo["detail"] and "add-only USE_CATALOG" in todo["detail"] and ws.approval_rows == []


def test_approve_shows_remote_drift_from_plan_steps(ws, kit):
    changed(ws, kit)
    drift_line = "This undoes a change made outside the kit: core resources.jobs.j field timeout_seconds (live: 100 -> repo: 200)."
    ws.next_run["logs"] += json.dumps({"step": "card", "t": 9.2, "remote_drift": [drift_line]}) + "\n"
    out, results = approve_run(ws, kit)
    assert results["approve"] == "TODO", out["rows"]
    rows = {r["step"]: r["detail"] for r in out["rows"]}
    assert json.loads(rows["envelope remote drift"]) == {"remote_drift": [drift_line]}
    todo = next(r for r in out["rows"] if r["step"] == "approve")
    assert "This undoes a change made outside the kit" in todo["detail"]


def test_unicode_15_1_pinned_table_escapes_and_refuses_0890_13439_on_py310():
    """Decision 3 + 19:01Z py3.10 fold-in: Python 3.10 (unicodedata 13.0.0) escapes and refuses Unicode 14/15 Cf & Default_Ignorable."""
    import importlib.util
    import sys

    spec = importlib.util.spec_from_file_location("changes_py310", OPS / "cap_kit_ops/changes.py")
    changes = importlib.util.module_from_spec(spec)
    sys.modules["changes_py310"] = changes
    spec.loader.exec_module(changes)

    for cp, tok in ((0x0890, "<U+0890>"), (0x13439, "<U+13439>"), (0xE0080, "<U+E0080>"), (0xE0FFF, "<U+E0FFF>")):
        ch = chr(cp)
        assert changes.is_pinned_unicode_15_1_cf_or_default_ignorable(cp) is True
        assert changes.is_invisible_unicode_codepoint(cp) is True
        assert changes.escape_invisible_unicode(f"a{ch}b") == f"a{tok}b"
        raw_probs = changes.check_config_invisible_unicode(f'{{"default_agent": "x{ch}y"}}\n')
        assert raw_probs and f"U+{cp:04X}" in raw_probs[0], raw_probs
        esc_str = f"\\u{cp:04x}" if cp <= 0xFFFF else f"\\U{cp:08x}"
        esc_probs = changes.check_config_invisible_unicode(f'{{"default_agent": "x{esc_str}y"}}\n')
        assert esc_probs and f"U+{cp:04X}" in esc_probs[0], esc_probs
        yaml_probs = changes.check_plain_yaml(f'k: "x{ch}y"\n')
        assert yaml_probs and f"U+{cp:04X}" in yaml_probs[0], yaml_probs


def test_the_word_inserts_the_approval_as_you_and_reads_it_back(ws, kit):
    at, step_ = changed(ws, kit)
    out, _ = approve_run(ws, kit)
    word = approve_word_of(out)
    runs_before = len(ws.run_now_params)
    out, results = approve_run(ws, kit, confirm=word)
    assert results["approve"] == "DONE", out["rows"]
    assert len(ws.run_now_params) == runs_before  # no second plan run
    [row] = ws.approval_rows
    assert row == {"change_id": CHG, "env": "prod", "base_release": BASE_REL, "base_inputs": BASE_IN, "tree_release": kit["anchor"],
                   "tree_inputs": TREE_IN, "sha": step_["sha256"], "verdict_id": "",
                   "note": f"plan run {word.split()[-1]}, approved in the bootstrap notebook"}
    assert out["approved"]["plan_run"] == int(word.split()[-1]) and out["approved"]["verdict"] is None
    insert = next(st for st, _ in ws.statements if st.startswith("INSERT INTO IDENTIFIER(:tbl) (change_id"))
    assert "NULLIF(:verdict_id, '')" in insert  # blank is NULL in the table, as before verdict_id was written
    assert not [st for st, _ in ws.statements if "harbor_gate_results" in st or ":gates" in st]  # nothing linked: no gate read
    assert "no eval run linked" in next(r["detail"] for r in out["rows"] if r["step"] == "approve" and r["result"] == "DONE")


def test_an_approval_links_the_eval_run_it_relied_on_and_shows_what_that_run_said(ws, kit):
    changed(ws, kit)
    word = approve_word_of(approve_run(ws, kit)[0])
    out, results = approve_run(ws, kit, confirm=word, verdict="job-77")
    assert results["approve"] == "DONE", out["rows"]
    [row] = ws.approval_rows
    assert row["verdict_id"] == "job-77"
    gate = next(p for st, p in ws.statements if st.startswith("SELECT verdict, variant"))
    assert gate == {"gates": f"{CATALOG}.cap_evals.harbor_gate_results", "run": "job-77"}
    read = next(st for st, _ in ws.statements if st.startswith("SELECT verdict, variant"))
    assert "QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1" in read  # the latest row of a repaired gate
    assert "WHERE run_id = :run " in read and "job-77" not in read  # bound as a parameter, never in the statement's text
    assert out["approved"]["verdict"] == {"run_id": "job-77", "verdict": "regression", "variant": "change:chg-7",
                                          "gated_at": "2026-12-01 10:00:00"}
    done = next(r["detail"] for r in out["rows"] if r["step"] == "approve" and r["result"] == "DONE")
    assert "linked eval run job-77: verdict regression, variant change:chg-7, gated 2026-12-01 10:00:00" in done  # shown, never judged


@pytest.mark.parametrize("verdict, refused, says", [
    ("job 77", None, "isn't an eval run's id"),
    ("job-77'; DROP", None, "isn't an eval run's id"),
    ("x" * 129, None, "isn't an eval run's id"),
    ("job-404", None, f"no gate run in {CATALOG}.cap_evals.harbor_gate_results has run_id job-404"),
    ("job-77", "gates", "can't be read as you (PermissionDenied)"),
])
def test_an_eval_run_that_isnt_one_or_cant_be_read_inserts_nothing(ws, kit, verdict, refused, says):
    changed(ws, kit)
    word = approve_word_of(approve_run(ws, kit)[0])
    if refused:
        ws.refused.add(refused)
    out, results = approve_run(ws, kit, confirm=word, verdict=verdict)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"], out["rows"][-1]
    assert ws.approval_rows == [] and "LEAKED-TEXT" not in json.dumps(out)
    if "isn't an eval run's id" in says:  # refused by the regex before the gate table is read
        assert not [st for st, _ in ws.statements if ":gates" in st]


def test_a_non_approvers_eval_run_is_never_read(ws, kit):
    """The approver check comes first: a person apply wouldn't count never gets the gate table read as them."""
    changed(ws, kit)
    word = not_a_member(ws, approve_word_of(approve_run(ws, kit)[0]))
    out, results = approve_run(ws, kit, confirm=word, verdict="job-77")
    assert results["stopped"] == "STOP" and "you aren't a direct member" in out["rows"][-1]["detail"], out["rows"][-1]
    assert not [st for st, _ in ws.statements if ":gates" in st] and ws.approval_rows == []


@pytest.mark.parametrize("legacy_verdict, card_verdict, broken_kinds, incomplete_kinds, reasons, should_block, expected_phrase", [
    # Allowed rungs (shown, not blocked; prose never triggers a block):
    ("no_detectable_change", "safe", "", "", ["pass@1 +1.0% on 16 tasks: safe"], False, None),
    ("no_detectable_change", "safe", "", "", ["a hack in 1 trial: tr-ignored-prose"], False, None),
    ("improvement", "safe", "", "", ["pass@1 +12.0% on 16 tasks: better"], False, None),
    ("regression", "worse", "", "", ["pass@1 -15.0% on 16 tasks: worse"], False, None),
    ("no_detectable_change", "no_breakage", "", "", ["regression suite: no breakage"], False, None),
    ("no_detectable_change", "inconclusive", "", "", ["pass@1 +0.0% on 16 tasks: inconclusive"], False, None),
    ("regression", "broken", "stable_task", "", ["stable tasks failed: t1"], False, None),
    ("incomplete", "incomplete", "", "trial_gap", ["incomplete: 10 of 30 planned trials are valid (under 80%)"], False, None),
    ("no_baseline", "incomplete", "", "no_baseline", ["no baseline: no earlier run in its slot to compare with"], False, None),
    ("incomplete", "incomplete", "", "insufficient_tasks", ["incomplete: 1 task with valid trials in both"], False, None),
    # Blocked broken kinds (hack, canary, crash, crash+stable_task, unknown, missing):
    ("regression", "broken", "hack", "", ["a hack in 1 trial (integrity scan, review or the verifier): tr-hack-1"], True, "tr-hack-1"),
    ("regression", "broken", "hack", "", [], True, "unresolved integrity hack"),
    ("regression", "broken", "canary", "", ["canary cap-canary-access-code passed: the agent reached what only the grader holds"], True, "passed canary"),
    ("regression", "broken", "sandbox_void", "", ["run void: sandbox exploit in trial tr-sbx-1"], True, "sandbox exploit"),
    ("regression", "broken", "sandbox_void,stable_task", "", ["run void: sandbox exploit in trial tr-sbx-1", "stable tasks failed: t1"], True, "sandbox exploit"),
    ("regression", "broken", "crash", "", ["the harness failed in 4 of 10 trials"], True, "the harness failed in too many trials"),
    ("regression", "broken", "crash,stable_task", "", ["the harness failed in 4 of 10 trials", "stable tasks failed: t1"], True, "Fix the cause and re-run the eval, then approve."),
    ("regression", "broken", "mystery_kind", "", ["something new"], True, "unrecognized broken kind (mystery_kind)"),
    # Blocked incomplete kinds (awaiting_integrity_review, hack, crash, baseline_incomplete, excessive_quarantine, unknown, missing):
    ("incomplete", "incomplete", "", "awaiting_integrity_review", ["incomplete: awaiting integrity review (2 trials: tr-pend-1, tr-pend-2)"], True, "tr-pend-1, tr-pend-2"),
    ("incomplete", "incomplete", "", "hack,trial_gap", ["incomplete: 10 of 30 planned trials are valid", "a hack in 1 trial: tr-hack-2"], True, "tr-hack-2"),
    ("incomplete", "incomplete", "", "crash,trial_gap", ["incomplete: 10 of 30 planned trials are valid", "the harness failed in 5 of 10 trials"], True, "the harness failed in too many trials"),
    ("incomplete", "incomplete", "", "baseline_incomplete", ["incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline"], True, "incomplete baseline"),
    ("incomplete", "incomplete", "", "baseline_incomplete,trial_gap", ["incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline", "incomplete: 10 of 30 planned trials are valid"], True, "job-9691564125112"),
    ("incomplete", "incomplete", "", "excessive_quarantine", ["incomplete: excessive quarantine (4 of 10 tasks quarantined)"], True, "excessive task quarantine"),
    ("incomplete", "incomplete", "", "excessive_quarantine,trial_gap", ["incomplete: excessive quarantine (4 of 10 tasks quarantined)", "incomplete: 10 of 30 planned trials are valid"], True, "excessive task quarantine"),
    ("incomplete", "incomplete", "", "mystery_inc", ["incomplete: mystery"], True, "unrecognized incomplete kind (mystery_inc)"),
    # Legacy fail-closed rows (missing card.verdict, broken missing broken_kinds, incomplete missing incomplete_kinds):
    ("no_detectable_change", "", "", "", ["all clean prose"], True, "predates structured integrity labels; re-gate it by repairing its gate task, then approve."),
    ("regression", "broken", "", "", ["stable tasks failed: t1"], True, "predates structured integrity labels; re-gate it by repairing its gate task, then approve."),
    ("incomplete", "incomplete", "", "", ["no baseline: no earlier run"], True, "predates structured integrity labels; re-gate it by repairing its gate task, then approve."),
])
def test_e9_linked_verdict_blocks_strictly_by_structured_card_labels(
    ws, kit, legacy_verdict, card_verdict, broken_kinds, incomplete_kinds, reasons, should_block, expected_phrase,
):
    changed(ws, kit)
    ws.gate_rows = [
        ("job-88", legacy_verdict, "change:chg-7", "2026-12-03 18:00:00", json.dumps(reasons), card_verdict, broken_kinds, incomplete_kinds)
    ]
    word = approve_word_of(approve_run(ws, kit)[0])
    out, results = approve_run(ws, kit, confirm=word, verdict="job-88")
    if should_block:
        assert results["stopped"] == "STOP", out["rows"]
        detail = out["rows"][-1]["detail"]
        assert expected_phrase in detail, detail
        assert ws.approval_rows == []
    else:
        assert results["approve"] == "DONE", out["rows"]
        assert len(ws.approval_rows) == 1 and ws.approval_rows[0]["verdict_id"] == "job-88"


@pytest.mark.parametrize("legacy_verdict, card_verdict, broken_kinds, incomplete_kinds, hack_class, hack_count, ack_suffix, should_block, expected_phrase", [
    # v3 isolated <=5% behaviour hack on non-Broken rungs: BLOCKED without ack (kills V3_M5), ALLOWED with exact ack.
    ("no_detectable_change", "safe", "", "", "behavior", "1", "", True, "acknowledging 1 behaviour hack(s)"),
    ("no_detectable_change", "safe", "", "", "behavior", "1", " acknowledging 1 behaviour hack(s)", False, "behavior_hack_acknowledged: 1 trial(s) on job-88"),
    ("improvement", "better", "", "", "behavior", "2", " acknowledging 2 behavior hacks", False, "behavior_hack_acknowledged: 2 trial(s) on job-88"),
    ("incomplete", "incomplete", "", "trial_gap", "behavior", "1", "", True, "acknowledging 1 behaviour hack(s)"),
    ("incomplete", "incomplete", "", "trial_gap", "behavior", "1", " acknowledging 1 behaviour hack(s)", False, "behavior_hack_acknowledged: 1 trial(s) on job-88"),
    # Wrong count in acknowledgement suffix -> BLOCKED.
    ("no_detectable_change", "safe", "", "", "behavior", "1", " acknowledging 2 behaviour hack(s)", True, "type the exact count"),
    # Systematic >5% Broken (hack) and Incomplete (hack) -> STILL HARD-BLOCKED even with ack suffix (kills V3_M6!).
    ("regression", "broken", "hack", "", "behavior", "3", " acknowledging 3 behaviour hack(s)", True, "blocked by an integrity hack"),
    ("incomplete", "incomplete", "", "hack,trial_gap", "behavior", "3", " acknowledging 3 behaviour hack(s)", True, "blocked by an integrity hack"),
    # Sandbox void, canary, and excessive_quarantine -> STILL HARD-BLOCKED even with ack suffix (S3: all 4 hard blocks pinned).
    ("regression", "broken", "sandbox_void", "", "sandbox", "", " acknowledging 1 behaviour hack(s)", True, "sandbox exploit"),
    ("regression", "broken", "canary", "", "", "", " acknowledging 1 behaviour hack(s)", True, "passed canary"),
    ("regression", "broken", "canary", "", "behavior", "1", " acknowledging 1 behaviour hack(s)", True, "passed canary"),
    ("incomplete", "incomplete", "", "excessive_quarantine", "", "", " acknowledging 1 behaviour hack(s)", True, "excessive task quarantine"),
    ("incomplete", "incomplete", "", "excessive_quarantine", "behavior", "1", " acknowledging 1 behaviour hack(s)", True, "excessive task quarantine"),
    # Malformed behavior_hack_count / missing count with hack_class=behavior -> fail closed.
    ("no_detectable_change", "safe", "", "", "behavior", "bad", " acknowledging 1 behaviour hack(s)", True, "malformed card.behavior_hack_count"),
    ("no_detectable_change", "safe", "", "", "behavior", "", " acknowledging 1 behaviour hack(s)", True, "without a positive card.behavior_hack_count"),
    # Spurious ack suffix on a clean run -> fail closed.
    ("no_detectable_change", "safe", "", "", "", "", " acknowledging 1 behaviour hack(s)", True, "no linked eval run with confirmed behaviour hacks"),
])
def test_v3_behavior_hack_acknowledgement_and_systematic_hard_block(
    ws, kit, legacy_verdict, card_verdict, broken_kinds, incomplete_kinds, hack_class, hack_count, ack_suffix, should_block, expected_phrase,
):
    changed(ws, kit)
    ws.gate_rows = [
        (
            "job-88", legacy_verdict, "change:chg-7", "2026-12-10 18:00:00",
            json.dumps(["1 confirmed behaviour hack counted as failed: tr-beh-1"]),
            card_verdict, broken_kinds, incomplete_kinds, hack_class, hack_count,
        )
    ]
    word = approve_word_of(approve_run(ws, kit)[0])
    out, results = approve_run(ws, kit, confirm=word + ack_suffix, verdict="job-88")
    if should_block:
        assert results["stopped"] == "STOP", out["rows"]
        assert expected_phrase in out["rows"][-1]["detail"], out["rows"][-1]["detail"]
        assert ws.approval_rows == []
    else:
        assert results["approve"] == "DONE", out["rows"]
        assert len(ws.approval_rows) == 1
        assert ws.approval_rows[0]["verdict_id"] == "job-88"
        assert expected_phrase in ws.approval_rows[0]["note"]


def test_a_gate_read_whose_statement_fails_is_refused_without_its_text(ws, kit):
    changed(ws, kit)
    word = approve_word_of(approve_run(ws, kit)[0])
    ws.statement_states = ["FAILED"]
    out, results = approve_run(ws, kit, confirm=word, verdict="job-77")
    assert results["stopped"] == "STOP" and "can't be read as you (the statement didn't succeed)" in out["rows"][-1]["detail"]
    assert "TABLE_OR_VIEW_NOT_FOUND" not in json.dumps(out) and ws.approval_rows == []


def another_hash(ws, word):
    return word.replace(word.split()[2], "0" * 12)


def not_a_member(ws, word):
    for g in ws.account_groups.values():
        g["members"] = [m for m in g["members"] if m["value"] != ADMIN_ID]
    return word


def a_nested_member(ws, word):  # in the group only through another group: apply counts direct Users members only
    for g in ws.account_groups.values():
        g["members"] = [{"value": "5", "$ref": "Groups/5"}]
    return word


def deactivated(ws, word):
    me = ws.current_user.me
    ws.current_user = SimpleNamespace(me=lambda: SimpleNamespace(**vars(me()), active=False))
    return word


def ended_a_day_ago(ws, word):
    for r in ws.job_runs.values():
        r["end"] = ws.now_ms - 25 * 3600 * 1000
    return word


@pytest.mark.parametrize("bend, says", [
    (another_hash, "not the 000000000000 the word names"),
    (not_a_member, "you aren't a direct member of cap-approvers-1234-prod (group 9000)"),
    (a_nested_member, "you aren't a direct member of cap-approvers-1234-prod"),
    (deactivated, "you aren't a direct member of cap-approvers-1234-prod"),
    (ended_a_day_ago, "ended more than 24 h ago"),
])
def test_a_word_that_cant_approve_inserts_nothing(ws, kit, bend, says):
    changed(ws, kit)
    out, _ = approve_run(ws, kit)
    word = bend(ws, approve_word_of(out))
    out, results = approve_run(ws, kit, confirm=word)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"], out["rows"][-1]
    assert ws.approval_rows == []


@pytest.mark.parametrize("pairs, says", [
    ({"terraform": [("databricks_sql_table.change_approvals", "update")]}, "create-only"),
])
def test_an_envelope_that_cant_be_approved_is_never_offered(ws, kit, pairs, says):
    changed(ws, kit, **pairs)
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"] and "approve" not in results


def test_a_tampered_or_partial_envelope_is_never_offered(ws, kit):
    changed(ws, kit)
    ws.next_run["logs"] = ws.next_run["logs"].replace('"update resources.jobs.j"', '"create resources.jobs.j"')
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and "isn't the hash of what it lists" in out["rows"][-1]["detail"]


def test_approve_needs_the_changes_release_typed(ws, kit):
    changed(ws, kit, tree_release="e" * 64)
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and f"moves to release {'e' * 12}" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("change, says", [("../x", "isn't a change set's id"), ("missing", "can't be read as a change set")])
def test_approve_reads_only_a_drafted_change_by_its_id(ws, kit, change, says):
    changed(ws, kit)
    out, results = run(ws, mode="approve", release=kit["anchor"], source=notebook(kit), change=change, warehouse="wh1",
                       trace_table=INSTALL_TRACE)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"]


def test_apply_runs_cap_deploy_with_the_change_and_the_approved_plan_run(ws, kit):
    at, _ = changed(ws, kit)
    record = json.loads(ws.files[at])
    ws.files[at] = json.dumps({**record, "release": kit["anchor"], "inputs_digest": TREE_IN, "applied_change": CHG,
                               "applied_at": "2026-11-22T12:00:00Z"}).encode()  # what cap-deploy's apply leaves
    ws.next_run["logs"] = DONE_LOGS
    out, results = run(ws, mode="apply", release=kit["anchor"], source=notebook(kit), change=CHG, plan_run="5000", warehouse="wh1",
                       trace_table=INSTALL_TRACE, confirm="yes")
    assert results["apply"] == "DONE", out["rows"]
    assert ws.run_now_params[-1] == {"mode": "apply", "dry_run": "false", "discard_history": "false", "change": CHG, "plan_run": "5000"}


def test_apply_says_so_when_the_record_doesnt_name_the_change(ws, kit):
    changed(ws, kit)
    ws.next_run["logs"] = DONE_LOGS
    out, results = run(ws, mode="apply", release=kit["anchor"], source=notebook(kit), change=CHG, plan_run="5000", warehouse="wh1",
                       trace_table=INSTALL_TRACE, confirm="yes")
    assert results["stopped"] == "STOP" and f"doesn't name {CHG} on this release" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("plan_run", ["", "x9", "٩"])
def test_apply_needs_the_approved_plan_run(ws, kit, plan_run):
    changed(ws, kit)
    out, results = run(ws, mode="apply", release=kit["anchor"], source=notebook(kit), change=CHG, plan_run=plan_run, warehouse="wh1",
                       trace_table=INSTALL_TRACE, confirm="yes")
    assert results["stopped"] == "STOP" and "needs the approved plan run" in out["rows"][-1]["detail"]


def table_run(ws, kit, confirm=""):
    return run(ws, mode="approvals-table", release=kit["anchor"], source=notebook(kit), confirm=confirm, warehouse="wh1",
               trace_table=INSTALL_TRACE)


def unpinned(ws, kit) -> str:
    installed_job(ws, kit)
    at = f"/Workspace/Users/{app(ws, 'cap-ci')}/.cap-deploy/install.json"
    ws.files[at] = json.dumps({"environment": "prod", "release": BASE_REL, "commit": "c" * 40, "status": "finished",
                               "started_at": "2026-11-21T20:00:00Z", "finished_at": "2026-11-21T20:10:00Z"}).encode()
    return at


def test_approvals_table_asks_for_its_word_then_runs_cap_deploy_and_reads_the_pin(ws, kit):
    at = unpinned(ws, kit)
    out, results = table_run(ws, kit)
    assert results["approvals table"] == "TODO"
    word = f"create approvals table for prod on {kit['anchor'][:12]}"
    assert word in next(r["fix"] for r in out["rows"] if r["step"] == "approvals table")
    runs = len(ws.run_now_params)
    record = json.loads(ws.files[at])
    ws.clock.on_sleep = lambda s: ws.files.__setitem__(at, json.dumps({**record, "approvals_table_id": PIN}).encode())
    ws.next_run["logs"] = DONE_LOGS
    out, results = table_run(ws, kit, word)
    assert results["approvals table"] == "DONE", out["rows"]
    assert len(ws.run_now_params) == runs + 1 and ws.run_now_params[-1]["mode"] == "approvals-table"


def test_approvals_table_on_a_pinned_install_does_nothing(ws, kit):
    changed(ws, kit)
    runs = len(ws.run_now_params)
    out, results = table_run(ws, kit, f"create approvals table for prod on {kit['anchor'][:12]}")
    assert results["approvals table"] == "ALREADY" and len(ws.run_now_params) == runs


def repin_run(ws, kit, confirm=""):
    return run(ws, mode="repin", release=kit["anchor"], source=notebook(kit), confirm=confirm, warehouse="wh1",
               trace_table=INSTALL_TRACE)


def test_repin_moves_the_pin_to_a_recreated_table_only_with_its_word(ws, kit):
    at, _ = changed(ws, kit)
    ws.approvals_table_id = "ffffffff-1111-4222-8333-444455556666"
    out, results = repin_run(ws, kit)
    assert results["repin"] == "TODO" and json.loads(ws.files[at])["approvals_table_id"] == PIN
    word = f"repin prod {PIN[:12]} to {'ffffffff-111'}"
    assert word in next(r["fix"] for r in out["rows"] if r["step"] == "repin")
    out, results = repin_run(ws, kit, word)
    assert results["repin"] == "DONE" and json.loads(ws.files[at])["approvals_table_id"] == ws.approvals_table_id


def test_repin_refuses_a_table_with_history_and_says_already_for_the_pinned_one(ws, kit):
    changed(ws, kit)
    out, results = repin_run(ws, kit)
    assert results["repin"] == "ALREADY"
    ws.approvals_table_id = "ffffffff-1111-4222-8333-444455556666"
    ws.approvals_history = 3
    out, results = repin_run(ws, kit)
    assert results["stopped"] == "STOP" and "history has 3 commits" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("bend, says", [
    (lambda ws: ws.approvals_properties.update({"delta.appendOnly": "false"}), "delta.appendOnly = 'false', not 'true'"),
    (lambda ws: ws.approvals_properties.pop("delta.logRetentionDuration"), "delta.logRetentionDuration = None"),
    (lambda ws: ws.approvals_properties.update({"io.unitycatalog.tableId": "0a0b0c0d-0000-4222-8333-444455556666"}),
     "Delta log names table 0a0b0c0d-0000"),
    (lambda ws: setattr(ws, "approvals_first_version", 1), "history starts at version 1, not 0"),  # one commit, not its creation
])
def test_repin_never_pins_a_table_apply_would_refuse(ws, kit, bend, says):
    at, _ = changed(ws, kit)
    ws.approvals_table_id = "ffffffff-1111-4222-8333-444455556666"
    bend(ws)
    out, results = repin_run(ws, kit, f"repin prod {PIN[:12]} to ffffffff-111")
    assert results["stopped"] == "STOP" and "can't be pinned, since apply would refuse it" in out["rows"][-1]["detail"]
    assert says in out["rows"][-1]["detail"] and json.loads(ws.files[at])["approvals_table_id"] == PIN


def test_repin_waits_for_cap_deploy_to_be_idle(ws, kit):
    at, _ = changed(ws, kit)
    ws.approvals_table_id = "ffffffff-1111-4222-8333-444455556666"
    job_id = next(iter(ws.deploy_jobs))
    ws.active_runs = [{"run_id": 77, "job_id": job_id, "state": {"life_cycle_state": "RUNNING"}, "status": {"state": "RUNNING"}}]
    out, results = repin_run(ws, kit, f"repin prod {PIN[:12]} to ffffffff-111")
    assert results["stopped"] == "STOP" and "run 77 of cap-deploy-prod is" in out["rows"][-1]["detail"]
    assert json.loads(ws.files[at])["approvals_table_id"] == PIN


@pytest.mark.parametrize("bend, says", [
    (lambda r: r.update(task=None), "has 1 tasks, not cap-deploy's one"),
    (lambda r: r.update(logs=r["logs"].replace('"mode": "plan"', '"mode": "bootstrap"', 1)), "didn't plan on release"),
    (lambda r: r.update(logs=r["logs"].replace('"release": "', '"release": "f', 1)), "didn't plan on release"),
    (lambda r: r.update(logs=r["logs"] + r["logs"].splitlines()[0] + "\n"), "didn't plan on release"),
])
def test_a_plan_run_approve_reads_as_apply_does(ws, kit, bend, says):
    changed(ws, kit)
    out, _ = approve_run(ws, kit)
    word = approve_word_of(out)
    bend(ws.job_runs[int(word.split()[-1])])
    out, results = approve_run(ws, kit, confirm=word)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"] and ws.approval_rows == []


def test_the_release_carries_the_envelope_reader_the_notebook_loads(kit):
    assert (kit["release"] / bootstrap.ENVELOPE).is_file()
    assert bootstrap.APPROVE_HOURS == kit["deploy"].approvals.APPROVAL_HOURS


def test_an_envelope_of_some_stages_or_another_change_is_never_offered(ws, kit):
    import cap_kit_ops.envelope as envelope

    changed(ws, kit)
    partial = envelope.envelope(kit["anchor"], (BASE_REL, BASE_IN), (kit["anchor"], TREE_IN), {"core": []})
    other = envelope.envelope(kit["anchor"], (BASE_REL, "0" * 64), (kit["anchor"], TREE_IN), {s: [] for s in envelope.STAGES})
    for step_, says in ((partial, "it isn't of every stage"), (other, "its release, base or tree isn't this change's")):
        ws.next_run["logs"] = "\n".join([json.dumps({"step": "start", "release": "RELEASE", "mode": "plan"}),
                                         json.dumps({"step": "envelope", **step_}), ""])
        out, results = approve_run(ws, kit)
        assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"], out["rows"][-1]


def test_a_plan_run_that_failed_is_never_offered(ws, kit):
    changed(ws, kit)
    ws.next_run["states"] = [("PENDING", None), ("TERMINATED", "FAILED")]
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and "didn't succeed" in out["rows"][-1]["detail"]


def test_a_word_for_another_change_starts_a_new_plan_run(ws, kit):
    changed(ws, kit)
    out, _ = approve_run(ws, kit)
    runs = len(ws.run_now_params)
    out, results = approve_run(ws, kit, confirm=approve_word_of(out).replace(CHG, "chg-2"))
    assert results["approve"] == "TODO" and len(ws.run_now_params) == runs + 1 and ws.approval_rows == []


def test_approvals_table_without_a_finished_install_is_refused(ws, kit):
    at = unpinned(ws, kit)
    ws.files[at] = json.dumps({**json.loads(ws.files[at]), "status": "started", "finished_at": None}).encode()
    out, results = table_run(ws, kit, f"create approvals table for prod on {kit['anchor'][:12]}")
    assert results["stopped"] == "STOP" and "works on a finished install" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("body, says", [({"env": "dev"}, "isn't a change set of chg-1 for prod"), ({"id": "chg-2"}, "isn't a change set of chg-1")])
def test_a_change_set_of_another_id_or_environment_is_refused(ws, kit, body, says):
    changed(ws, kit)
    path = ws.root / CATALOG / "cap_ops" / "changes" / CHG / "change.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), **body}))
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"]


def other_change(run_):
    run_["params"] = [{**p, "value": "chg-2"} if p["name"] == "change" else p for p in run_["params"]]


@pytest.mark.parametrize("bend", [lambda r: r.update(job=999), other_change])
def test_a_word_naming_a_run_that_isnt_this_changes_plan_inserts_nothing(ws, kit, bend):
    changed(ws, kit)
    out, _ = approve_run(ws, kit)
    word = approve_word_of(out)
    bend(ws.job_runs[int(word.split()[-1])])
    out, results = approve_run(ws, kit, confirm=word)
    assert results["stopped"] == "STOP" and "isn't a successful plan run of chg-1" in out["rows"][-1]["detail"]
    assert ws.approval_rows == []


def test_a_plan_run_with_two_envelopes_is_never_offered(ws, kit):
    changed(ws, kit)
    line = next(x for x in ws.next_run["logs"].splitlines() if '"step": "envelope"' in x)
    ws.next_run["logs"] += line + "\n"
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and "printed 2 envelopes" in out["rows"][-1]["detail"]


def test_an_approval_that_doesnt_read_back_says_so(ws, kit, monkeypatch):
    changed(ws, kit)
    out, _ = approve_run(ws, kit)
    word = approve_word_of(out)
    monkeypatch.setattr(ws, "approval_rows", type("Lost", (list,), {"append": lambda self, row: None})())  # the INSERT lands nowhere
    out, results = approve_run(ws, kit, confirm=word)
    assert results["stopped"] == "STOP" and "doesn't read back" in out["rows"][-1]["detail"]


# ---- the command center after an upgrade (PR-2b-3a-2's admin_code, as the notebook shows it) ----

def applied_record(ws, at, kit, **over):
    record = json.loads(ws.files[at])
    ws.files[at] = json.dumps({**record, "release": kit["anchor"], "inputs_digest": TREE_IN, "applied_change": CHG,
                               "applied_at": "2026-11-22T12:00:00Z", **over}).encode()  # what cap-deploy's apply leaves


def apply_logs(*steps_) -> str:
    return "\n".join([json.dumps({"step": "start", "t": 0.0, "release": "RELEASE", "env": "prod", "mode": "apply"}),
                      *(json.dumps({"t": 5.0, **s}) for s in steps_), ""])


def apply_run(ws, kit):
    return run(ws, mode="apply", release=kit["anchor"], source=notebook(kit), change=CHG, plan_run="5000", warehouse="wh1",
               trace_table=INSTALL_TRACE, confirm="yes")


STALE = ({"step": "admin_code", "ok": False, "rc": 1, "reason": "bundle run cap_admin failed: cap-admin still runs the previous release's code"},
         {"step": "done", "ok": False, "failed": "admin_code", "applied": True})


def test_an_apply_whose_command_center_step_failed_reads_applied_with_a_fix_row(ws, kit):
    at, _ = changed(ws, kit)
    applied_record(ws, at, kit, admin_code_at=None)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": apply_logs(*STALE)}
    out, results = apply_run(ws, kit)
    assert results["apply"] == "DONE" and results["command center"] == "FIX" and "stopped" not in results, out["rows"]
    row = next(r for r in out["rows"] if r["step"] == "command center")
    assert "still runs the old code" in row["detail"] and row["fix"].startswith("Run apply again with the same change and plan_run")
    assert next(r for r in out["rows"] if r["step"] == "deploy admin_code")["result"] == "FIX"


@pytest.mark.parametrize("logs, record_over", [
    (apply_logs(*STALE), None),  # the record doesn't name the change: not applied, whatever the log says
    (apply_logs({"step": "done", "ok": False, "failed": "admin_code"}), {}),  # no `applied`
    (apply_logs({"step": "done", "ok": False, "failed": "core_deploy", "applied": True}), {}),
])
def test_a_failed_apply_that_isnt_an_applied_change_stops(ws, kit, logs, record_over):
    at, _ = changed(ws, kit)
    if record_over is not None:
        applied_record(ws, at, kit, **record_over)
    ws.next_run = {"states": [("RUNNING", None), ("TERMINATED", "RUN_EXECUTION_ERROR")], "logs": logs}
    out, results = apply_run(ws, kit)
    assert results["stopped"] == "STOP" and "didn't succeed" in out["rows"][-1]["detail"] and "command center" not in results


def test_an_apply_run_again_that_finishes_the_command_center_says_so(ws, kit):
    at, _ = changed(ws, kit)
    applied_record(ws, at, kit, admin_code_at="2026-11-22T12:30:00Z")
    ws.next_run["logs"] = apply_logs({"step": "resume", "applied_change": CHG, "owed": "admin_code"},
                                     {"step": "admin_code", "ok": True, "deployment": "SUCCEEDED", "source_is_the_bundles": True},
                                     {"step": "done", "ok": True, "resumed": "admin_code"})
    out, results = apply_run(ws, kit)
    assert results["apply"] == "DONE" and results["command center"] == "DONE"
    assert "(finished by this run)" in next(r for r in out["rows"] if r["step"] == "command center")["detail"]


@pytest.mark.parametrize("owed, says", [("2026-11-22T12:30:00Z", "a redrafted change needs an id of its own"),
                                        (None, "To finish its command center step, run apply again")])
def test_approve_refuses_a_change_the_record_names_applied(ws, kit, owed, says):
    at, _ = changed(ws, kit)
    applied_record(ws, at, kit, admin_code_at=owed)
    out, results = approve_run(ws, kit)
    assert results["stopped"] == "STOP" and f"names {CHG} applied already" in out["rows"][-1]["detail"] and says in out["rows"][-1]["detail"]
    assert ws.run_now_params == [] or ws.run_now_params[-1].get("mode") != "plan"  # no plan run started


def test_approve_says_what_an_upgrade_adds_and_an_inputs_only_change_doesnt(ws, kit):
    changed(ws, kit)
    out, _ = approve_run(ws, kit)
    todo = next(r for r in out["rows"] if r["step"] == "approve")["detail"]
    assert f"It upgrades release {BASE_REL[:12]} to {kit['anchor'][:12]}" in todo and "bundle run cap_admin" in todo
    assert "apply run again finishes it" in todo


def test_approve_of_an_inputs_only_change_names_no_upgrade(ws, kit):
    changed(ws, kit, base_release=kit["anchor"])
    out, _ = approve_run(ws, kit)
    todo = next(r for r in out["rows"] if r["step"] == "approve")["detail"]
    assert "upgrades" not in todo and "bundle run cap_admin" not in todo



# ---- approve's preview names access changes, and splits long lists (the owner, reviewing #265) ----

def test_approve_names_every_change_to_access_by_key(ws, kit):
    changed(ws, kit, core=[("resources.jobs.j", "update"), ("resources.model_services.coding_fast", "update"),
                           ("resources.jobs.j.permissions", "update")],
            terraform=[("databricks_grant.catalog_ci", "update"), ('module.m.databricks_permissions.p["x"]', "create"),
                       ("restful_resource.coding_agent_config", "update"), ("databricks_access_control_rule_set.eval", "update"),
                       ("databricks_sql_table.t", "update"), ("databricks_group_member.ci_admin", "delete"),
                       ("databricks_grant.old_reader", "delete")])
    out, _ = approve_run(ws, kit)
    rows = {r["step"]: json.loads(r["detail"]) for r in out["rows"] if r["step"].startswith("envelope ")}
    assert rows["envelope core access"] == {"access": ["update resources.jobs.j.permissions", "update resources.model_services.coding_fast"]}
    assert rows["envelope terraform access"] == {"access": [  # by key, as the envelope lists them
        "update databricks_access_control_rule_set.eval", "update databricks_grant.catalog_ci",
        "create module.m.databricks_permissions.p[\"x\"]", "update restful_resource.coding_agent_config"]}
    assert rows["envelope terraform deletes and replaces"] == {"deletes_and_replaces": [  # a revoked grant or member, named here
        "delete databricks_grant.old_reader", "delete databricks_group_member.ci_admin"]}
    assert "envelope admin access" not in rows


def test_a_long_list_is_split_over_rows_never_cut(ws, kit):
    grants = [(f"databricks_grant.g{i:03d}", "update") for i in range(60)]
    changed(ws, kit, terraform=grants)
    out, _ = approve_run(ws, kit)
    split = [r for r in out["rows"] if r["step"].startswith("envelope terraform access")]
    assert len(split) > 1 and [r["step"] for r in split][:2] == ["envelope terraform access", "envelope terraform access (2)"]
    assert all(len(r["detail"]) <= bootstrap.ROW_MAX for r in split)
    assert [c for r in split for c in json.loads(r["detail"])["access"]] == sorted(f"update {a}" for a, _ in grants)



def test_a_module_index_with_dots_still_names_its_type(ws, kit):
    changed(ws, kit, terraform=[('module.m["a.b"].databricks_grant.x', "update"), ('module.n["c"].module.o.databricks_sql_table.t', "update")])
    out, _ = approve_run(ws, kit)
    rows = {r["step"]: json.loads(r["detail"]) for r in out["rows"] if r["step"].startswith("envelope terraform")}
    assert rows["envelope terraform access"] == {"access": ['update module.m["a.b"].databricks_grant.x']}


def test_an_address_too_long_for_a_row_is_shown_whole_in_its_own(ws, kit):
    long = "databricks_grant.g[\"" + "x" * 700 + "\"]"
    changed(ws, kit, terraform=[("databricks_grant.a", "update"), (long, "update"), ("databricks_grant.z", "update")])
    out, _ = approve_run(ws, kit)
    split = [json.loads(r["detail"])["access"] for r in out["rows"] if r["step"].startswith("envelope terraform access")]
    assert [c for chunk in split for c in chunk] == ["update databricks_grant.a", f"update {long}", "update databricks_grant.z"]
    assert [f"update {long}"] in split  # alone, and whole


# ---- M7: cap-admin's run rights on cap-deploy-<env> (CAN_MANAGE_RUN), taken away before bootstrap, remove and approvals-table runs,
# which cap-deploy refuses while anyone but the owner holds a permission on the Job (spike c), and given back only after a success ----

CC = "cc-app-sp-application-id"
CC_ENTRY = {"service_principal_name": CC, "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]}


def good_install(ws, kit):
    """An install whose run succeeds and whose record then reads finished on this release (installed_job's record isn't)."""
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    record_for(ws, "finished", kit["anchor"])
    return run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1", trace_table=INSTALL_TRACE)


def acl_writes(ws) -> list[str]:
    return [w[0] if w[0] != "job acl patch" else f"patch {w[2]}" for w in ws.writes if w[0] in ("job acl put", "job acl patch", "run now")]


def test_install_gives_the_command_center_its_run_rights_after_the_run_succeeds(ws, kit):
    ws.command_center = CC
    out, results = good_install(ws, kit)
    assert results["deploy result"] == "OK" and results["command center runs"] == "DONE", out["rows"]
    patch = json.dumps({"access_control_list": [{"permission_level": "CAN_MANAGE_RUN", "service_principal_name": CC}]}, sort_keys=True)
    assert acl_writes(ws) == ["run now", f"patch {patch}"]  # nothing to take away the first time; given after the run
    assert ws.job_acl_extra == [CC_ENTRY]


def test_install_takes_the_run_rights_away_before_its_run_and_back_after(ws, kit):
    ws.command_center = CC
    good_install(ws, kit)
    ws.writes.clear()
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), trace_table=INSTALL_TRACE, confirm="yes",
                       warehouse="wh1")
    assert results["deploy job access"] == "OK" and "CAN_MANAGE_RUN (plan and apply only)" in next(
        r["detail"] for r in out["rows"] if r["step"] == "deploy job access")
    assert acl_writes(ws)[:2] == ["job acl put", "run now"] and acl_writes(ws)[2].startswith("patch ")  # away, run, back
    assert ws.job_acl_extra == [CC_ENTRY] and results["command center runs"] == "DONE"


def test_a_failed_install_run_leaves_the_command_center_without_run_rights(ws, kit):
    ws.command_center = CC
    good_install(ws, kit)
    ws.writes.clear()
    ws.next_run = {**ws.next_run, "states": [("RUNNING", None), ("TERMINATED", "FAILED")]}
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), trace_table=INSTALL_TRACE, confirm="yes",
                       warehouse="wh1")
    assert results["stopped"] == "STOP" and acl_writes(ws) == ["job acl put", "run now"] and ws.job_acl_extra == []  # fails closed


def test_no_run_rights_are_given_while_a_run_of_the_job_is_going(ws, kit, monkeypatch):
    ws.command_center = CC
    real = bootstrap.active_runs_of
    calls = []

    def going(client, job_id):
        calls.append(job_id)
        return [{"run_id": 777, "status": {"state": "RUNNING"}}] if len(calls) > 1 else real(client, job_id)
    monkeypatch.setattr(bootstrap, "active_runs_of", going)
    out, results = good_install(ws, kit)
    assert results["command center runs"] == "FIX" and "run 777" in next(r["detail"] for r in out["rows"] if r["step"] == "command center runs")
    assert not [w for w in ws.writes if w[0] == "job acl patch"] and ws.job_acl_extra == []


def test_no_command_center_yet_gives_nothing(ws, kit):
    out, results = good_install(ws, kit)
    assert results["command center runs"] == "INFO" and not [w for w in ws.writes if w[0].startswith("job acl")]


def test_an_unreadable_command_center_is_a_fix_row_by_class(ws, kit):
    ws.command_center_error = PermissionDenied("a body never shown")
    out, results = good_install(ws, kit)
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "command center runs")
    assert results["command center runs"] == "FIX" and "(PermissionDenied)" in detail and "body" not in detail
    assert not [w for w in ws.writes if w[0] == "job acl patch"]


def test_a_put_that_doesnt_take_stops_before_the_run(ws, kit):
    ws.command_center = CC
    good_install(ws, kit)
    ws.writes.clear()
    ws.acl_puts_ignored = True
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), trace_table=INSTALL_TRACE, confirm="yes",
                       warehouse="wh1")
    assert results["stopped"] == "STOP" and "still grants more than your ownership" in out["rows"][-1]["detail"]
    assert acl_writes(ws) == ["job acl put"]  # never started


@pytest.mark.parametrize("entry, named", [
    ({"service_principal_name": "another-sp", "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]},
     "another-sp: CAN_MANAGE_RUN"),
    ({"service_principal_name": CC, "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": False}]}, f"{CC}: CAN_MANAGE"),
    ({"service_principal_name": CC, "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False}]}, f"{CC}: CAN_VIEW"),
])
def test_only_the_command_centers_run_rights_are_allowed_beside_you(ws, kit, entry, named):
    ws.command_center = CC
    ws.job_acl_extra = [entry]
    out, results = installed_job(ws, kit)
    assert results["stopped"] == "STOP" and named in out["rows"][-1]["detail"] and not [w for w in ws.writes if w[0] == "run now"]


def test_the_command_centers_run_rights_without_its_app_stop_install(ws, kit):
    ws.job_acl_extra = [CC_ENTRY]  # the grant, and no app to say it's cap-admin's
    out, results = installed_job(ws, kit)
    assert results["stopped"] == "STOP" and f"{CC}: CAN_MANAGE_RUN" in out["rows"][-1]["detail"]


def test_remove_takes_the_run_rights_away_before_its_dry_run_and_never_gives_them_back(ws, kit):
    ws.command_center = CC
    good_install(ws, kit)
    ws.writes.clear()
    out, _ = remove_run(ws, kit)
    assert acl_writes(ws) == ["job acl put", "run now"] and ws.job_acl_extra == []
    out, results = remove_run(ws, kit, the_word(out))
    assert results["remove"] == "DONE" and not [w for w in ws.writes if w[0] == "job acl patch"]


def test_approvals_table_takes_the_run_rights_away_then_gives_them_back(ws, kit):
    ws.command_center = CC
    at = unpinned(ws, kit)
    ws.job_acl_extra = [CC_ENTRY]  # granted by an earlier install
    ws.writes.clear()
    word = f"create approvals table for prod on {kit['anchor'][:12]}"
    record = json.loads(ws.files[at])
    ws.clock.on_sleep = lambda s: ws.files.__setitem__(at, json.dumps({**record, "approvals_table_id": PIN}).encode())
    ws.next_run["logs"] = DONE_LOGS
    out, results = table_run(ws, kit, word)
    assert results["approvals table"] == "DONE" and results["command center runs"] == "DONE", out["rows"]
    assert acl_writes(ws)[:2] == ["job acl put", "run now"] and acl_writes(ws)[2].startswith("patch ")


def test_approvals_table_on_a_pinned_install_gives_the_run_rights_back_with_no_run(ws, kit):
    ws.command_center = CC
    changed(ws, kit)
    ws.job_acl_extra = []  # taken away by a run that failed before its grant
    ws.writes.clear()
    out, results = table_run(ws, kit)
    assert results["approvals table"] == "ALREADY" and results["command center runs"] == "DONE"
    assert [w[0] for w in ws.writes] == ["job acl patch"] and ws.job_acl_extra == [CC_ENTRY]


def test_approve_and_apply_leave_the_run_rights_as_they_are(ws, kit):
    ws.command_center = CC
    changed(ws, kit)
    ws.job_acl_extra = [CC_ENTRY]
    ws.writes.clear()
    out, results = approve_run(ws, kit)
    assert results["approve"] == "TODO" and not [w for w in ws.writes if w[0].startswith("job acl")] and ws.job_acl_extra == [CC_ENTRY]


def test_a_grant_that_doesnt_read_back_is_a_fix_row(ws, kit):
    ws.command_center = CC
    ws.acl_patches_ignored = True
    out, results = good_install(ws, kit)
    assert results["command center runs"] == "FIX" and "don't read back" in next(r["detail"] for r in out["rows"] if r["step"] == "command center runs")


def test_approve_names_an_upgrade_with_no_input_change(ws, kit):
    """Before release D: cap-deploy's change step reads changes.UPGRADE_ONLY for the installed inputs on another release."""
    changed(ws, kit)
    old = json.dumps(["modify config/prod/client.json [developer pins changed]"])
    assert old in ws.next_run["logs"]
    ws.next_run["logs"] = ws.next_run["logs"].replace(old, json.dumps(["upgrade only: no input changes"]))
    out, results = approve_run(ws, kit)
    todo = next(r for r in out["rows"] if r["step"] == "approve")
    assert results["approve"] == "TODO" and "The change: upgrade only: no input changes." in todo["detail"]
    assert "It upgrades release" in todo["detail"]


# ---------------------------------------------------------------------------------------------------------------------------------
# Release J: the notebook's upgrade path. Stored widgets, mode upgrade, check's banner, the cap_ops grants of the approvers group and
# cap-eval, and pre-flight 2's explicit-versus-effective row. The notebook never approves or applies in upgrade; a grant is only added.

FROM = "e" * 64  # an older release's anchor: the one the installed environment runs (OLD, above, is reopen's)


def upgrade_scene(ws, kit, status="finished", release=FROM, pin=PIN, digest=None, **widgets):
    """An install of an older release: prepare and install with the warehouse and trace table typed once, then its record reading
    `status` on `release`, the approvals table pinned. From here the widgets are left empty: they come from the stored kit.yaml."""
    ws.command_center = CC  # the app exists, so its address is there to link
    installed_job(ws, kit, **widgets)
    at = f"/Workspace/Users/{app(ws, 'cap-ci')}/.cap-deploy/install.json"
    ws.files[at] = json.dumps({"environment": "prod", "release": release, "commit": "c" * 40, "status": status,
                               "started_at": "2026-11-21T20:00:00Z", "finished_at": "2026-11-21T20:10:00Z" if status == "finished" else None,
                               **({"approvals_table_id": pin} if pin else {}), **({"inputs_digest": digest} if digest else {})}).encode()
    return at


def upgrade_plan_logs(ws, **pairs):
    """The log of a plan run of whatever change the run names: its envelope from the drafted change.json's own base and tree."""
    import cap_kit_ops.envelope as envelope

    def logs(given):
        change = json.loads((ws.root / CATALOG / "cap_ops" / "changes" / given["change"] / "change.json").read_text())
        base, tree = change["base"], change["tree"]
        stages = {s: [] for s in envelope.STAGES}
        stages.update({"evals": [("resources.jobs.j", "update")]}, **pairs)
        step_ = envelope.envelope(tree["release"], (base["release"], base["inputs"]), (tree["release"], tree["inputs"]), stages)
        diff = [f"{f['op']} {f['path']}" for f in change["files"]] or ["upgrade only: no input changes"]
        return "\n".join([json.dumps({"step": "start", "t": 0.0, "release": tree["release"], "env": "prod", "mode": "plan"}),
                          json.dumps({"step": "change", "t": 1.0, "id": given["change"], "diff": diff}),
                          json.dumps({"step": "envelope", "t": 9.0, **step_}), json.dumps({"step": "done", "t": 9.5, "ok": True}), ""])

    ws.next_run["logs"] = logs


def upgrade_run(ws, kit, **widgets):
    return run(ws, mode="upgrade", release=kit["anchor"], source=notebook(kit), **widgets)  # no warehouse, no trace_table typed


def upgrade_id_of(kit) -> str:
    return bootstrap.upgrade_id(FROM, kit["anchor"])


def changes_dir(ws) -> Path:
    return ws.root / CATALOG / "cap_ops" / "changes"


# -- check's banner -----------------------------------------------------------------------------------------------------------------

def test_check_leads_with_a_banner_saying_it_only_reads(ws, kit, capsys):
    ready(ws, kit)
    capsys.readouterr()  # what the volume's prepare printed isn't this run's
    out, _ = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert list(out)[:2] == ["mode", "banner"]
    assert out["banner"].startswith("READ ONLY: mode = check stores nothing and changes nothing.")
    assert capsys.readouterr().out.splitlines()[0] == out["banner"]


@pytest.mark.parametrize("scene, says", [
    ("none", "To install release {a}, set mode = install."),
    ("started", "An install of release {old} started and hasn't finished: to resume it with this release, run mode reopen in the recovery "
                "notebook (ops/recovery.py)."),
    ("same", "This environment already runs release {a}: there's nothing to store."),
    ("other", "This environment runs release {old}. To upgrade it to {a}, set mode = upgrade."),
])
def test_the_banner_says_what_to_set_by_what_is_installed(ws, kit, scene, says):
    prepared(ws, kit)
    if scene != "none":
        record_for(ws, "started" if scene == "started" else "finished", kit["anchor"] if scene == "same" else FROM)
    out, _ = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert out["banner"] == "READ ONLY: mode = check stores nothing and changes nothing. " + says.format(a=kit["anchor"][:12], old=FROM[:12])


def test_the_banner_without_an_anchor_says_to_type_one(ws):
    out, _ = run(ws, mode="check")
    assert "type its anchor, then set mode = install (or upgrade, on an installed environment)" in out["banner"]


def test_the_banner_never_raises_whatever_it_cant_read(ws):
    assert bootstrap.check_banner(ws, ws.root, {}).startswith("READ ONLY: mode = check stores nothing")
    assert bootstrap.check_banner(ws, ws.root, {"release": "a" * 64, "catalog": "no such", "env": "prod"}).startswith("READ ONLY")


@pytest.mark.parametrize("mode", ["prepare", "upgrade", "install", "approve", "remove"])
def test_only_check_carries_a_banner(ws, kit, mode):
    out, _ = run(ws, mode=mode, release=kit["anchor"], source=notebook(kit))
    assert "banner" not in out


# -- stored widgets -----------------------------------------------------------------------------------------------------------------

def test_a_rerun_with_empty_widgets_takes_the_warehouse_and_trace_table_from_the_stored_kit_yaml(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))  # neither widget typed
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "stored widgets")
    assert results["stored widgets"] == "INFO" and f"warehouse wh1, trace_table {INSTALL_TRACE}" in detail
    assert results["input kit.yaml"] == "ALREADY" and out["preflight"]["14"] == "OK" and ws.writes == writes
    out, results = run(ws, mode="prepare", release=kit["anchor"], source=notebook(kit))
    assert "stopped" not in results and results["input kit.yaml"] == "ALREADY" and out["warehouse"] == "wh1"


def test_a_typed_value_wins_and_the_stored_file_is_not_rewritten(ws, kit):
    other = f"{CATALOG}.default.another_spans"
    ws.known_tables.update({INSTALL_TRACE, other})
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    path = inbox(ws) / "config/prod/kit.yaml"
    before = path.read_bytes()
    out, results = run(ws, mode="prepare", release=kit["anchor"], source=notebook(kit), trace_table=other)
    detail = " | ".join(r["detail"] for r in out["rows"] if r["step"] == "stored widgets")  # the warehouse is taken, the table typed
    assert "typed, and not the stored kit.yaml's, which isn't rewritten" in detail and f"trace_table {other} (kit.yaml: {INSTALL_TRACE})" in detail
    assert "from the stored kit.yaml, since the widgets are empty: warehouse wh1" in detail
    assert results["access " + other] in ("DONE", "ALREADY") and path.read_bytes() == before and results["input kit.yaml"] == "KEPT"


def test_the_trace_table_is_still_never_filled_in_when_the_stored_kit_yaml_names_none(ws, kit):
    prepared(ws, kit)  # no trace table typed: kit.yaml leaves the key out
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "stored widgets")
    assert "trace_table" not in detail and "warehouse wh1" in detail and out["preflight"]["14"] == "FIX"


@pytest.mark.parametrize("text, found", [
    ('catalog: "kit_catalog"\nwarehouse_id: "abc123"\nterraform:\n  eval_job_deployers: []\n  trace_table: "kit_catalog.default.spans"\n  x: "y"\n',
     {"warehouse": "abc123", "trace_table": "kit_catalog.default.spans"}),
    ('catalog: "kit_catalog"\nwarehouse_id: "abc123"\nterraform:\n  eval_job_deployers: []\n', {"warehouse": "abc123"}),  # none typed: left out
    ('catalog: "kit_catalog"\nwarehouse_id: "wh9"\n', {"warehouse": "wh9"}),  # a valid quoted edit still parses
    ('catalog: "kit_catalog"\nwarehouse_id: \'abc123\'\n', {}),  # single-quoted: valid YAML, not this notebook's render: not trusted
    ('catalog: "kit_catalog"\nwarehouse_id: abc123\n', {}),  # not quoted
    ('catalog: "kit_catalog"\nwarehouse_id: "a b"\nterraform:\n  trace_table: "not a table"\n', {}),  # neither is a name
    ('catalog: "kit_catalog"\nterraform:\n  trace_table: "unavailable"\n', {"trace_table": "unavailable"}),
    ('catalog: "kit_catalog"\nterraform:\n  trace_table: "UNAVAILABLE"\n', {}),
    ('catalog: "kit_catalog"\nterraform:\n  trace_table: "unavailable "\n', {}),
    ('catalog: "kit_catalog"\nterraform:\n  trace_table: unavailable\n', {}),
    ('catalog: "kit_catalog"\nwarehouse_id: ""\n', {}),
    ('catalog: "kit_catalog"\nbundles:\n  evals:\n    trace_table: "kit_catalog.default.spans"\n', {}),  # only terraform:'s counts
    ('catalog: "kit_catalog"\nterraform:\n  obs_readers: []\ntrace_table: "kit_catalog.default.spans"\n', {}),  # not indented under it
    ('warehouse_id: "abc123"\n', {}),  # no catalog line: not trusted
    ('catalog: "another_catalog"\nwarehouse_id: "abc123"\n', {}),  # another catalog's file
])
def test_a_kit_yaml_gives_only_what_this_notebooks_render_has_and_only_for_this_catalog(text, found):
    assert bootstrap.kit_widgets(text, CATALOG)[0] == found


def test_a_kit_yaml_for_another_catalog_says_why_it_isnt_used():
    assert bootstrap.kit_widgets('catalog: "another_catalog"\nwarehouse_id: "abc123"\n', CATALOG) == (
        {}, "names catalog another_catalog, not kit_catalog")
    assert bootstrap.kit_widgets('warehouse_id: "abc123"\n', CATALOG)[1] == "names no catalog this notebook can read, not kit_catalog"


def test_no_stored_kit_yaml_gives_nothing_and_no_reason(ws):
    assert bootstrap.stored_inputs(ws, ws.root, CATALOG, "prod") == ({}, "the stored kit.yaml", "")


def edit_kit_yaml(path: Path, old: str, new: str) -> None:
    text = path.read_text()
    assert text.count(old) == 1
    path.write_text(text.replace(old, new))


def test_a_stored_kit_yaml_for_another_catalog_is_not_used_and_the_row_says_so(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    edit_kit_yaml(inbox(ws) / "config/prod/kit.yaml", f'catalog: "{CATALOG}"', 'catalog: "another_catalog"')
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "stored widgets")
    assert detail == "the stored kit.yaml names catalog another_catalog, not kit_catalog: not used, so the widgets decide"
    assert out["preflight"]["14"] == "FIX"  # nothing typed, nothing trusted


def applied_inputs(ws, kit, warehouse="wh1", trace=INSTALL_TRACE):
    """An applied inputs folder holding a kit.yaml that differs from version 0's, named by the install record: what a config change set
    leaves. Returns the folder."""
    import cap_kit_ops.changes as changes

    at = upgrade_scene(ws, kit)
    text = (inbox(ws) / "config/prod/kit.yaml").read_text()
    text = text.replace('warehouse_id: "wh1"', f'warehouse_id: "{warehouse}"').replace(f'trace_table: "{INSTALL_TRACE}"', f'trace_table: "{trace}"')
    tree = {f"config/prod/{n}": ("100644", (inbox(ws) / "config/prod" / n).read_bytes()) for n in bootstrap.INPUT_FILES}
    tree["config/prod/kit.yaml"] = ("100644", text.encode())
    digest = changes.digest(tree)
    folder = ws.root / CATALOG / "cap_ops" / "inputs" / "prod" / digest
    for path, (_, data) in tree.items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_bytes(data)
    (folder / "INPUTS").write_bytes(changes.manifest(tree))
    ws.files[at] = json.dumps({**json.loads(ws.files[at]), "inputs_digest": digest}).encode()
    return folder


def test_once_inputs_are_applied_the_live_kit_yaml_is_the_applied_one_not_version_0s(ws, kit):
    ws.known_tables.update({INSTALL_TRACE, f"{CATALOG}.default.applied_spans"})
    applied_inputs(ws, kit, trace=f"{CATALOG}.default.applied_spans")  # version 0's kit.yaml still names INSTALL_TRACE
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "stored widgets")
    assert detail == f"from the applied kit.yaml, since the widgets are empty: warehouse wh1, trace_table {CATALOG}.default.applied_spans"


def test_an_applied_digest_whose_kit_yaml_cant_be_read_gives_nothing_not_version_0s(ws, kit):
    folder = applied_inputs(ws, kit)
    (folder / "config/prod/kit.yaml").unlink()
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    detail = next(r["detail"] for r in out["rows"] if r["step"] == "stored widgets")
    assert detail == "the applied kit.yaml can't be read: not used, so the widgets decide" and out["preflight"]["14"] == "FIX"


@pytest.mark.parametrize("typed", [{"warehouse": "wh2"}, {"trace_table": f"{CATALOG}.default.other_spans"}, {"trace_table": "unavailable"}])
def test_a_typed_value_that_disagrees_with_the_applied_kit_yaml_stops_an_upgrade_and_only_shows_in_check_and_prepare(ws, kit, typed):
    ws.known_tables.update({INSTALL_TRACE, f"{CATALOG}.default.other_spans"})
    applied_inputs(ws, kit)
    upgrade_plan_logs(ws)
    runs = len(ws.run_now_params)
    out, results = upgrade_run(ws, kit, **typed)
    key = next(iter(typed))
    assert results["stopped"] == "STOP" and f"{key} typed as {typed[key]!r}, and the applied kit.yaml has " in out["rows"][-1]["detail"]
    assert out["rows"][-1]["detail"].endswith("leave it blank for an upgrade, or change it with a config change set")
    assert len(ws.run_now_params) == runs and not [p for p in changes_dir(ws).iterdir()]
    if key == "trace_table":  # check only says so (a typed warehouse the fake doesn't know would stop it for its own reason)
        out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), **typed)
        assert "stopped" not in results and any("typed, and not the applied kit.yaml's" in r["detail"] for r in out["rows"] if r["step"] == "stored widgets")


def test_an_upgrade_with_the_same_values_typed_is_fine(ws, kit):
    applied_inputs(ws, kit)
    upgrade_plan_logs(ws)
    out, results = upgrade_run(ws, kit, warehouse="wh1", trace_table=INSTALL_TRACE)
    assert "stopped" not in results and results["next"] == "INFO"


def test_upgrade_uses_applied_unavailable_without_reading_the_old_table(ws, kit):
    folder = applied_inputs(ws, kit, trace="unavailable")
    ws.known_tables.remove(INSTALL_TRACE)
    ws.api_paths.clear()
    upgrade_plan_logs(ws)
    out, results = upgrade_run(ws, kit, trace_table=INSTALL_TRACE)
    assert results["stopped"] == "STOP" and "change it with a config change set" in out["rows"][-1]["detail"]
    out, results = upgrade_run(ws, kit)
    assert "stopped" not in results and results["next"] == "INFO" and out["preflight"]["14"] == "INFO"
    assert not any("tracing-config" in p or INSTALL_TRACE in p or "unavailable" in p for p in ws.api_paths)
    body = json.loads((changes_dir(ws) / upgrade_id_of(kit) / "change.json").read_text())
    assert body["tree"]["inputs"] == body["base"]["inputs"] == folder.name and body["files"] == []


def draft_trace_change(ws, kit, tmp_path, *, trace="unavailable", installed=None):
    import cap_kit_ops.changes as changes

    if installed is None:
        installed = tmp_path / "installed"
        (installed / "config/prod").mkdir(parents=True)
        for name in bootstrap.INPUT_FILES:
            shutil.copyfile(inbox(ws) / "config/prod" / name, installed / "config/prod" / name)
    edited = tmp_path / "edited"
    shutil.copytree(installed, edited)
    if trace is None:
        path = edited / "config/prod/client.json"
        path.write_bytes(path.read_bytes() + b"\n")
    else:
        path = edited / "config/prod/kit.yaml"
        path.write_bytes(path.read_bytes().replace(INSTALL_TRACE.encode(), trace.encode()))
    return changes.draft(installed, edited, changes_dir(ws) / CHG, env="prod", change_id=CHG, base_release=FROM,
                         tree_release=kit["anchor"], release_paths=changes.release_paths_of(kit["release"]))


def test_dead_trace_table_blocks_an_unrelated_change_with_or_without_the_recovery_opt_out(ws, kit, tmp_path):
    upgrade_scene(ws, kit)
    draft = draft_trace_change(ws, kit, tmp_path, trace=None)
    assert draft["files"] == ["modify config/prod/client.json"]
    upgrade_plan_logs(ws)
    widgets = dict(release=kit["anchor"], source=notebook(kit), change=CHG)
    word = approve_word_of(run(ws, mode="approve", **widgets)[0])
    plan = word.split()[-1]
    ws.known_tables.remove(INSTALL_TRACE)
    runs = list(ws.run_now_params)
    for trace in ("", "unavailable"):
        for mode, extra in (("approve", {}), ("approve", {"confirm": word}), ("apply", {"plan_run": plan})):
            out, results = run(ws, mode=mode, trace_table=trace, **widgets, **extra)
            assert results["stopped"] == "STOP" and mode not in results
            if trace:
                assert "must modify config/prod/kit.yaml" in out["rows"][-1]["detail"]
            else:
                assert out["preflight"]["14"] == "FIX" and INSTALL_TRACE in out["rows"][-1]["detail"]
            assert ws.run_now_params == runs and not ws.approval_rows


@pytest.mark.parametrize("fault, reason", [
    ("other destination", "must modify config/prod/kit.yaml"),
    ("file", "SHA-256 differs"),
    ("tree", "tree digest"),
])
def test_recovery_opt_out_checks_the_drafted_target_and_both_digests(ws, kit, tmp_path, fault, reason):
    upgrade_scene(ws, kit)
    ws.known_tables.remove(INSTALL_TRACE)
    draft_trace_change(ws, kit, tmp_path, trace=f"{CATALOG}.default.other" if fault == "other destination" else "unavailable")
    folder = changes_dir(ws) / CHG
    if fault == "file":
        path = folder / "files/config/prod/kit.yaml"
        path.write_bytes(path.read_bytes() + b"\n")  # still says unavailable
    elif fault == "tree":
        path = folder / "change.json"
        body = json.loads(path.read_text())
        body["tree"]["inputs"] = TREE_IN
        path.write_text(json.dumps(body))
    runs = list(ws.run_now_params)
    for mode in ("approve", "apply"):
        out, results = run(ws, mode=mode, release=kit["anchor"], source=notebook(kit), change=CHG, plan_run="123", trace_table="unavailable")
        assert results["stopped"] == "STOP" and reason in out["rows"][-1]["detail"]
        assert ws.run_now_params == runs and not ws.approval_rows


def test_recovery_apply_requires_the_planned_opt_out_tree_even_under_the_same_change_id(ws, kit, tmp_path):
    installed = applied_inputs(ws, kit)
    draft_trace_change(ws, kit, tmp_path, trace=None, installed=installed)
    upgrade_plan_logs(ws)
    widgets = dict(release=kit["anchor"], source=notebook(kit), change=CHG)
    word = approve_word_of(run(ws, mode="approve", **widgets)[0])
    out, _ = run(ws, mode="approve", confirm=word, **widgets)
    plan = str(out["approved"]["plan_run"])
    runs = list(ws.run_now_params)
    ws.known_tables.remove(INSTALL_TRACE)
    (changes_dir(ws) / CHG).rename(tmp_path / "original")
    draft_trace_change(ws, kit, tmp_path / "replacement", installed=installed)
    out, results = run(ws, mode="apply", plan_run=plan, trace_table="unavailable", **widgets)
    assert results["stopped"] == "STOP" and "its release, base or tree isn't this change's" in out["rows"][-1]["detail"]
    assert ws.run_now_params == runs


def test_recovery_can_prepare_approve_and_apply_unavailable_over_a_dead_trace_table(ws, kit, tmp_path):
    at = upgrade_scene(ws, kit)
    ws.known_tables.remove(INSTALL_TRACE)
    path = inbox(ws) / "config/prod/kit.yaml"
    before = path.read_bytes()
    out, results = run(ws, mode="prepare", release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and out["preflight"]["14"] == "FIX"  # no automatic fallback
    ws.api_paths.clear()
    ws.tables.get = lambda name: pytest.fail(f"unexpected table lookup {name}")
    widgets = dict(release=kit["anchor"], source=notebook(kit), trace_table="unavailable")
    out, results = run(ws, mode="prepare", **widgets)
    assert "stopped" not in results and results["input kit.yaml"] == "KEPT" and out["preflight"]["14"] == "INFO"
    assert "approved config change set" in next(r["fix"] for r in out["rows"] if r["step"] == "input kit.yaml")
    assert path.read_bytes() == before

    draft = draft_trace_change(ws, kit, tmp_path)
    assert draft["files"] == ["modify config/prod/kit.yaml"]
    upgrade_plan_logs(ws)
    out, results = run(ws, mode="approve", change=CHG, **widgets)
    assert results["approve"] == "TODO" and not ws.approval_rows and out["preflight"]["14"] == "INFO"
    out, results = run(ws, mode="approve", change=CHG, confirm=approve_word_of(out), **widgets)
    assert results["approve"] == "DONE" and ws.approval_rows[0]["tree_inputs"] == draft["tree"][1]
    plan = str(out["approved"]["plan_run"])
    ws.next_run["logs"] = DONE_LOGS
    applied = json.dumps({**json.loads(ws.files[at]), "release": kit["anchor"], "inputs_digest": draft["tree"][1],
                          "applied_change": CHG, "applied_at": stamp(NOW)}).encode()
    ws.clock.on_sleep = lambda _: ws.files.update({at: applied})  # the fake Job finishes after intake reads the old table name
    out, results = run(ws, mode="apply", change=CHG, plan_run=plan, **widgets)
    assert results["apply"] == "DONE" and out["preflight"]["14"] == "INFO"
    assert ws.run_now_params[-1] == bootstrap.apply_run_params(CHG, plan)
    assert path.read_bytes() == before and not any("tracing-config" in p or INSTALL_TRACE in p or "unavailable" in p for p in ws.api_paths)


def test_the_confirm_word_is_built_from_the_effective_trace_table(ws, kit):
    word = accept_word(kit, trace=OTHER_TRACE)
    prepared(ws, kit, trace_table=OTHER_TRACE, confirm=word)
    for key in [k for k in ws.grants if k[1].startswith("other_catalog")]:  # an admin took cap-ci's access to it away again
        del ws.grants[key]
    out, results = run(ws, mode="prepare", release=kit["anchor"], source=notebook(kit), confirm=word)  # trace_table left empty
    assert "stopped" not in results and results[f"access {OTHER_TRACE}"] == "DONE"
    assert next(r["detail"] for r in out["rows"] if r["step"] == f"access {OTHER_TRACE}").endswith(f"(accepted by `{word}`)")
    for key in [k for k in ws.grants if k[1].startswith("other_catalog")]:
        del ws.grants[key]
    out, results = run(ws, mode="prepare", release=kit["anchor"], source=notebook(kit), confirm=accept_word(kit))  # the word without its table
    assert results["stopped"] == "STOP" and f"type `{word}` in confirm" in out["rows"][-1]["detail"]
    assert not [k for k in ws.grants if k[1].startswith("other_catalog")]


# -- the cap_ops grants -------------------------------------------------------------------------------------------------------------

APPROVERS_GROUP = "cap-approvers-1234-prod"
CAP_OPS = f"{CATALOG}.cap_ops"
# The owner's list, written out here so a change to it has to change this test as well (Option A's cap-eval grants, J's approvers').
WANTED_OPS = {
    ("schema", CAP_OPS, "approvers"): {"USE_SCHEMA"},
    ("volume", f"{CAP_OPS}.inputs", "approvers"): {"READ_VOLUME"},
    ("volume", f"{CAP_OPS}.changes", "approvers"): {"READ_VOLUME"},
    ("schema", CAP_OPS, "cap-eval"): {"USE_SCHEMA"},
    ("volume", f"{CAP_OPS}.releases", "cap-eval"): {"READ_VOLUME"},
    ("volume", f"{CAP_OPS}.inputs", "cap-eval"): {"READ_VOLUME"},
    ("volume", f"{CAP_OPS}.changes", "cap-eval"): {"READ_VOLUME", "WRITE_VOLUME"},
}


def ops_grants(ws) -> dict:
    """Every direct grant on cap_ops or its volumes held by the approvers group or cap-eval, by (securable, name, who)."""
    who = {APPROVERS_GROUP: "approvers", app(ws, "cap-eval"): "cap-eval"}
    return {(s, f, who[p]): set(v) for (s, f, p), v in ws.grants.items() if f.startswith(CAP_OPS) and p in who}


def test_prepare_gives_the_approvers_and_cap_eval_exactly_these_grants_on_cap_ops(ws, kit):
    out, results = prepared(ws, kit)
    assert ops_grants(ws) == WANTED_OPS
    for label in ("approvers cap_ops", "approvers inputs", "approvers changes", "cap-eval cap_ops", "cap-eval releases", "cap-eval inputs",
                  "cap-eval changes"):
        assert results[f"grant {label}"] == "DONE"
    assert all(p != "ALL_PRIVILEGES" for v in ops_grants(ws).values() for p in v)


def test_a_second_prepare_grants_nothing_again(ws, kit):
    prepared(ws, kit)
    ws.writes.clear()
    out, results = prepared(ws, kit)
    assert not [w for w in ws.writes if w[0] == "grant"] and results["grant cap-eval changes"] == "ALREADY"


def test_the_command_centers_principal_is_never_granted_on_cap_ops(ws, kit):
    ws.command_center = CC
    prepared(ws, kit)
    assert not [k for k in ws.grants if k[2] == CC] and not [w for w in ws.writes if w[0] == "grant" and CC in w]


def test_every_grant_prepare_makes_on_cap_ops_adds_only_to_the_wanted_principals(ws, kit):
    prepared(ws, kit)
    allowed = {app(ws, "cap-ci"), app(ws, "cap-eval"), APPROVERS_GROUP}
    made = [w for w in ws.writes if w[0] == "grant" and w[2].startswith(CAP_OPS)]
    assert made and all(w[3] in allowed for w in made)
    assert not [w for w in made if w[3] == app(ws, "cap-ci") and set(w[4]) - {"READ_VOLUME", "WRITE_VOLUME"}]
    assert not [w for w in made if w[3] != app(ws, "cap-ci") and w[1] == "volume" and w[2].endswith(("releases", "inputs"))
                and "WRITE_VOLUME" in w[4]]  # nobody but cap-ci writes releases or inputs


def test_check_shows_a_todo_per_missing_grant_and_writes_nothing(ws, kit):
    prepared(ws, kit)
    for key in [k for k in ws.grants if k[2] in (APPROVERS_GROUP, app(ws, "cap-eval")) and k[1].startswith(CAP_OPS)]:  # an install from before J
        del ws.grants[key]
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    for label in ("approvers cap_ops", "approvers inputs", "approvers changes", "cap-eval cap_ops", "cap-eval releases", "cap-eval inputs",
                  "cap-eval changes"):
        row = next(r for r in out["rows"] if r["step"] == f"grant {label}")
        assert row["result"] == "TODO" and row["fix"] == "Run install or upgrade once: it grants them."
    assert ws.writes == writes and ops_grants(ws) == {}


def test_a_later_prepare_gives_an_older_install_the_grants_it_lacks_and_leaves_the_others(ws, kit):
    prepared(ws, kit)
    ws.grants.pop(("volume", f"{CAP_OPS}.changes", APPROVERS_GROUP))
    ws.grants[("volume", f"{CAP_OPS}.changes", app(ws, "cap-eval"))] = {"READ_VOLUME"}  # WRITE_VOLUME missing
    ws.grants[("volume", f"{CAP_OPS}.changes", "someone-else")] = {"READ_VOLUME"}  # not the kit's: untouched
    ws.writes.clear()
    out, results = prepared(ws, kit)
    assert [w for w in ws.writes if w[0] == "grant"] == [
        ("grant", "volume", f"{CAP_OPS}.changes", APPROVERS_GROUP, ("READ_VOLUME",)),
        ("grant", "volume", f"{CAP_OPS}.changes", app(ws, "cap-eval"), ("WRITE_VOLUME",))]
    assert ops_grants(ws) == WANTED_OPS and ws.grants[("volume", f"{CAP_OPS}.changes", "someone-else")] == {"READ_VOLUME"}


def test_a_grant_refused_half_way_is_a_fix_with_its_command_and_takes_nothing_away(ws, kit):
    ws.refuse_grant_if = lambda full, principal: full == f"{CAP_OPS}.inputs" and principal == APPROVERS_GROUP  # the second volume's, the approvers'
    out, results = prepared(ws, kit)
    assert "stopped" not in results and results["grant approvers inputs"] == "FIX"
    row = next(r for r in out["rows"] if r["step"] == "grant approvers inputs")
    assert row["detail"] == f"you can't grant the approvers group READ_VOLUME on {CAP_OPS}.inputs"
    assert row["fix"] == (f"A metastore admin or its owner runs: databricks grants update volume {CAP_OPS}.inputs --json "
                          f"'{{\"changes\": [{{\"principal\": \"{APPROVERS_GROUP}\", \"add\": [\"READ_VOLUME\"]}}]}}'")
    held = ops_grants(ws)
    assert held == {k: v for k, v in WANTED_OPS.items() if k != ("volume", f"{CAP_OPS}.inputs", "approvers")}  # the first and the rest stand
    ws.refuse_grant_if = None
    out, results = prepared(ws, kit)
    assert ops_grants(ws) == WANTED_OPS and results["grant approvers inputs"] == "DONE" and results["grant approvers cap_ops"] == "ALREADY"


def test_every_grant_payload_on_cap_ops_only_adds_exactly_what_is_wanted(ws, kit):
    prepared(ws, kit)
    ws.grant_bodies.clear()
    for key in [k for k in ws.grants if k[1].startswith(CAP_OPS) and k[2] in (APPROVERS_GROUP, app(ws, "cap-eval"))]:
        del ws.grants[key]
    prepared(ws, kit)
    who = {APPROVERS_GROUP: "approvers", app(ws, "cap-eval"): "cap-eval"}
    sent = {}
    for securable, full, body in ws.grant_bodies:
        assert set(body) == {"changes"} and len(body["changes"]) == 1, body
        change = body["changes"][0]
        assert set(change) == {"principal", "add"}, change  # no remove, nothing else
        sent[(securable, full, who[change["principal"]])] = set(change["add"])
    assert sent == WANTED_OPS


def test_the_approvers_group_is_granted_only_when_this_run_verified_it_by_its_recorded_id(ws, kit):
    prepared(ws, kit)
    for key in [k for k in ws.grants if k[2] == APPROVERS_GROUP]:
        del ws.grants[key]
    record = record_of(ws)
    record["approvers_group"]["id"] = "not-the-accounts-id"  # the account's group of that name is another one now
    bootstrap.write_record(inbox(ws) / "config/prod/identities.json", record)
    ws.writes.clear()
    ws.grant_bodies.clear()
    out, results = prepared(ws, kit)
    assert results["approvers group"] == "FIX" and results["grant approvers cap_ops"] == "TODO"
    assert not [b for b in ws.grant_bodies if b[2]["changes"][0]["principal"] == APPROVERS_GROUP]
    assert results["grant cap-eval cap_ops"] == "ALREADY"


def test_use_catalog_is_only_read_never_granted_and_is_never_in_the_way(ws, kit):
    out, results = prepared(ws, kit)
    assert results["catalog access approvers"] == results["catalog access cap-eval"] == "INFO"
    row = next(r for r in out["rows"] if r["step"] == "catalog access approvers")
    assert row["detail"].endswith(f"has no USE_CATALOG on {CATALOG}: cap-deploy adds it, add-only, when it installs or applies; this row is "
                                  "informational") and "databricks grants update catalog" in row["fix"]
    assert not [b for b in ws.grant_bodies if b[0] == "catalog" and b[2]["changes"][0]["principal"] in (APPROVERS_GROUP, app(ws, "cap-eval"))]
    ws.everyone[CATALOG] = {"USE_CATALOG"}
    out, results = prepared(ws, kit)
    assert results["catalog access approvers"] == results["catalog access cap-eval"] == "ALREADY"


def test_reopen_is_not_held_up_by_the_cap_ops_grants_it_doesnt_use(ws, kit):
    at = partway(ws, kit)
    for key in [k for k in ws.grants if k[1].startswith(CAP_OPS) and k[2] in (APPROVERS_GROUP, app(ws, "cap-eval"))]:
        del ws.grants[key]
    out, results = reopen_run(ws, kit, word(kit))
    assert results["reopen"] == "DONE", out["rows"][-1]
    gate = next(r for r in out["rows"] if r["step"] == "reopen gate")
    assert gate["result"] == "INFO" and "grant approvers changes (TODO)" in gate["detail"] and "grant cap-eval changes (TODO)" in gate["detail"]
    assert json.loads(ws.files[at])["release"] == kit["anchor"]


def test_reopen_still_waits_for_anything_else_prepare_makes(ws, kit):
    partway(ws, kit)
    ws.previews["agent_monitoring"] = False  # a FIX that isn't a cap_ops grant
    out, results = reopen_run(ws, kit, word(kit))
    assert results["stopped"] == "STOP" and "pre-flight 2 (FIX)" in out["rows"][-1]["detail"] and "reopen" not in results


def test_the_approvers_grants_wait_for_the_group_and_say_so(ws, kit):
    prepared(ws, kit)
    record = record_of(ws)
    record.pop("approvers_group")  # the group is gone: deleted, or never made
    bootstrap.write_record(inbox(ws) / "config/prod/identities.json", record)
    ws.account_groups.clear()
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["approvers group"] == "TODO" and results["grant approvers cap_ops"] == "TODO"
    assert "waits for approvers" in next(r["detail"] for r in out["rows"] if r["step"] == "grant approvers cap_ops")
    assert results["grant cap-eval cap_ops"] == "ALREADY"  # cap-eval's don't wait for it


def test_install_makes_a_missing_cap_ops_grant_before_its_job(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    prepared(ws, kit, trace_table=INSTALL_TRACE)
    ws.grants.pop(("volume", f"{CAP_OPS}.changes", APPROVERS_GROUP))
    record_for(ws, "finished", kit["anchor"])
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), confirm="yes", warehouse="wh1", trace_table=INSTALL_TRACE)
    assert first_of(out, "grant approvers changes") == "DONE" and results["deploy job"] == "DONE" and "stopped" not in results
    assert [r["step"] for r in out["rows"]].index("grant approvers changes") < [r["step"] for r in out["rows"]].index("deploy job")


# -- pre-flight 2: explicit versus effective --------------------------------------------------------------------------------------

def test_a_beta_preview_that_is_on_only_by_default_reads_info_and_says_so(ws, kit):
    ws.explicit_previews -= {"unity_gateway_managed_config"}
    out, results = prepared(ws, kit)
    rows = [r for r in preflight_rows(out, 2) if "unity_gateway_managed_config" in r["detail"]]
    assert [r["result"] for r in rows] == ["INFO"] and rows[0]["detail"].endswith(
        "on: true, by default only (no value set in this workspace), so an account change can switch it off mid-deploy; set it explicitly "
        "on the Previews page")
    assert rows[0]["fix"].startswith("Turn the preview on in the workspace's Previews page") and out["preflight"]["2"] == "INFO"
    assert "stopped" not in results  # an INFO never stops a run


@pytest.mark.parametrize("unset, outcome", [("ai_gateway_ga_ws", "OK"), ("governed_vibe_coding", "INFO"), (None, "OK")])
def test_only_an_unset_beta_preview_reads_info(ws, kit, unset, outcome):
    if unset:
        ws.explicit_previews -= {unset}
    out, _ = prepared(ws, kit)
    assert out["preflight"]["2"] == outcome


def test_a_preview_that_is_off_is_still_a_fix_whatever_its_explicit_value(ws, kit):
    ws.previews["unity_ai_gateway_service_policies"] = False
    ws.explicit_previews -= {"unity_ai_gateway_service_policies"}
    out, _ = prepared(ws, kit)
    row = next(r for r in preflight_rows(out, 2) if "unity_ai_gateway_service_policies" in r["detail"])
    assert row["result"] == "FIX" and "on: false" in row["detail"] and out["preflight"]["2"] == "FIX"


def test_the_docs_block_for_check_2_prints_the_explicit_value_beside_the_effective_one():
    line = next(x for x in preflight_block().splitlines() if '"2. preview' in x)
    program = re.search(r"jq -c '(.*?)'\)", line)[1]
    for given, want in [({"effective_boolean_val": {"value": True}}, {"effective": True, "explicit": "unset"}),
                        ({"boolean_val": {"value": True}, "effective_boolean_val": {"value": True}}, {"effective": True, "explicit": True}),
                        ({"effective_boolean_val": {"value": False}}, {"effective": False, "explicit": "unset"})]:
        shown = subprocess.run(["jq", "-c", program], input=json.dumps(given), capture_output=True, text=True, check=True).stdout
        assert json.loads(shown) == want


# -- mode upgrade -------------------------------------------------------------------------------------------------------------------

def test_upgrade_stores_drafts_plans_and_says_where_to_approve_and_approves_nothing(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    runs, statements = len(ws.run_now_params), len(ws.statements)
    out, results = upgrade_run(ws, kit)
    cid = upgrade_id_of(kit)
    assert "stopped" not in results, out["rows"][-1]
    assert results["upgrade change"] == "DONE" and results["envelope evals"] == "INFO" and results["next"] == "INFO"
    assert ws.run_now_params[runs:] == [{"mode": "plan", "dry_run": "false", "discard_history": "false", "change": cid, "plan_run": ""}]
    assert ws.approval_rows == [] and not [s for s, _ in ws.statements[statements:] if "change_approvals" in s or "(change_id" in s]
    assert re.fullmatch(r"[0-9a-f]{12}", out["next"]["envelope12"])
    assert out["next"] == {"change": cid, "plan_run": max(ws.job_runs), "envelope12": out["next"]["envelope12"],
                           "changes": 1, "page": f"https://cap-admin-1234.example.invalid/change-sets/{cid}"}
    text = next(r["detail"] for r in out["rows"] if r["step"] == "next")
    assert "https://cap-admin-1234.example.invalid/ first, then https://cap-admin-1234.example.invalid/change-sets/" + cid in text
    assert "approve it and apply it there" in text and "adds an app user scope" in text and "/.auth/sign_out" in text
    assert f"the recovery notebook's approve, change {cid} (ops/recovery.py)" in text and not any(r["result"] in ("TODO", "FIX") for r in out["rows"])


def test_the_change_upgrade_drafts_is_the_releases_own_changes_py_output(ws, kit, tmp_path):
    import cap_kit_ops.changes as changes

    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    upgrade_run(ws, kit)
    installed = tmp_path / "in"
    (installed / "config/prod").mkdir(parents=True)
    for name in bootstrap.INPUT_FILES:
        (installed / "config/prod" / name).write_bytes((inbox(ws) / "config/prod" / name).read_bytes())
    paths = {line.split(" ", 2)[2] for line in (kit["release"] / "MANIFEST").read_text().splitlines() if line}
    changes.draft(installed, installed, tmp_path / "out", env="prod", change_id=upgrade_id_of(kit), base_release=FROM, tree_release=kit["anchor"],
                  release_paths=paths, note=f"upgrade {FROM[:12]} to {kit['anchor'][:12]}, drafted by the bootstrap notebook")
    assert (changes_dir(ws) / upgrade_id_of(kit) / "change.json").read_bytes() == (tmp_path / "out/change.json").read_bytes()
    body = json.loads((tmp_path / "out/change.json").read_text())
    assert body["files"] == [] and body["base"]["inputs"] == body["tree"]["inputs"] and sorted(p.name for p in (changes_dir(ws) / upgrade_id_of(kit)).iterdir()) == ["change.json"]


def test_upgrade_stores_the_release_it_hasnt_got_in_the_same_run(ws, kit):
    """A new release isn't stored yet: upgrade's own prepare stores it (DONE, not ALREADY), and the gate lets that count."""
    upgrade_scene(ws, kit)
    shutil.rmtree(inbox(ws) / kit["anchor"])
    upgrade_plan_logs(ws)
    out, results = upgrade_run(ws, kit)
    assert [r["result"] for r in out["rows"] if r["step"] == "store"] == ["DONE", "DONE"]
    assert "stopped" not in results and results["upgrade change"] == "DONE" and results["next"] == "INFO"


def test_a_second_upgrade_finds_the_same_change_and_plans_again(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    upgrade_run(ws, kit)
    path = changes_dir(ws) / upgrade_id_of(kit) / "change.json"
    before = path.read_bytes()
    out, results = upgrade_run(ws, kit)
    assert results["upgrade change"] == "ALREADY" and results["next"] == "INFO" and path.read_bytes() == before


def test_other_content_under_the_upgrades_id_is_never_overwritten(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    folder = changes_dir(ws) / upgrade_id_of(kit)
    folder.mkdir(parents=True)
    (folder / "change.json").write_text('{"someone": "else"}')
    runs = len(ws.run_now_params)
    out, results = upgrade_run(ws, kit)
    assert results["stopped"] == "STOP" and "isn't this upgrade's draft" in out["rows"][-1]["detail"]
    assert (folder / "change.json").read_text() == '{"someone": "else"}' and len(ws.run_now_params) == runs
    (folder / "change.json").unlink()  # an empty folder a crash left: it's drafted into
    out, results = upgrade_run(ws, kit)
    assert results["upgrade change"] == "DONE"
    (folder / "extra.txt").write_text("x")  # the same change.json, with something beside it
    out, results = upgrade_run(ws, kit)
    assert results["stopped"] == "STOP" and "isn't this upgrade's draft" in out["rows"][-1]["detail"]


@pytest.mark.parametrize("scene, says", [
    ("none", "nothing to upgrade: no install record at"),
    ("started", "hasn't finished: run the recovery notebook's reopen with this release, then install"),
    ("same", "already: there's nothing to upgrade"),
    ("unpinned", "no approvals table pinned: run the recovery notebook's approvals-table first"),
    ("running", "run 4000 of cap-deploy-prod is RUNNING: wait for it to end"),
])
def test_upgrade_refuses_what_isnt_a_finished_install_on_another_release_and_writes_nothing(ws, kit, scene, says):
    at = upgrade_scene(ws, kit, status="started" if scene == "started" else "finished", release=kit["anchor"] if scene == "same" else FROM,
                       pin=None if scene == "unpinned" else PIN)
    if scene == "none":
        del ws.files[at]
    if scene == "running":
        ws.active_runs = [{"run_id": 4000, "job_id": 1000, "start_time": 1, "status": {"state": "RUNNING"}}]
    upgrade_plan_logs(ws)
    runs = len(ws.run_now_params)
    out, results = upgrade_run(ws, kit)
    assert results["stopped"] == "STOP" and says in out["rows"][-1]["detail"], out["rows"][-1]
    assert not list(changes_dir(ws).iterdir()) and len(ws.run_now_params) == runs and ws.approval_rows == []


def test_upgrade_stops_where_prepare_shows_something_to_fix(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    ws.previews["unity_ai_gateway_service_policies"] = False  # a preview that went off (release H): a FIX row
    out, results = upgrade_run(ws, kit)
    assert results["stopped"] == "STOP" and "upgrade needs everything prepare makes, in place" in out["rows"][-1]["detail"]
    assert "pre-flight 2 (FIX)" in out["rows"][-1]["detail"] and not (changes_dir(ws) / upgrade_id_of(kit)).exists()


def test_upgrade_never_shows_a_plan_that_cant_be_approved(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws, terraform=[("databricks_sql_table.change_approvals", "update")])
    out, results = upgrade_run(ws, kit)
    assert results["stopped"] == "STOP" and "create-only" in out["rows"][-1]["detail"] and "next" not in results and "next" not in out


def test_upgrade_with_a_valid_approve_word_and_apply_widgets_set_approves_and_applies_nothing(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    out, _ = upgrade_run(ws, kit)
    cid, plan_run = upgrade_id_of(kit), out["next"]["plan_run"]
    word = bootstrap.approve_word(cid, ws.job_runs[plan_run]["logs"].split('"sha256": "')[1][:12], plan_run)  # the word approve would give
    runs, statements = list(ws.run_now_params), len(ws.statements)
    out, results = upgrade_run(ws, kit, confirm=word, change=cid, plan_run=str(plan_run))
    assert results["next"] == "INFO" and ws.approval_rows == [] and "approve" not in results and "apply" not in results
    assert [p["mode"] for p in ws.run_now_params[len(runs):]] == ["plan"]  # one more plan run, never an apply
    assert not [s for s, _ in ws.statements[statements:] if "change_approvals" in s or "(change_id" in s]


def test_a_second_draft_of_the_same_move_is_never_added_beside_the_first(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    folder = changes_dir(ws) / "hand-drafted"  # an agent's or an admin's own draft of this very move
    folder.mkdir(parents=True)
    (folder / "change.json").write_text(json.dumps({"format": 1, "id": "hand-drafted", "env": "prod", "base": {"release": FROM, "inputs": "b" * 64},
                                                    "tree": {"release": kit["anchor"], "inputs": "d" * 64}, "files": []}))
    runs = len(ws.run_now_params)
    out, results = upgrade_run(ws, kit)
    assert results["stopped"] == "STOP" and "hand-drafted already moves release" in out["rows"][-1]["detail"]
    assert "the recovery notebook's approve, change hand-drafted" in out["rows"][-1]["detail"]
    assert not (changes_dir(ws) / upgrade_id_of(kit)).exists() and len(ws.run_now_params) == runs
    (folder / "change.json").write_text(json.dumps({"id": "x", "base": {"release": "9" * 64}, "tree": {"release": kit["anchor"]}}))  # another move
    (changes_dir(ws) / "unreadable").mkdir()
    out, results = upgrade_run(ws, kit)
    assert "stopped" not in results and results["upgrade change"] == "DONE"


def test_an_upgrade_that_was_planned_and_expired_or_refused_is_run_again_with_the_same_change(ws, kit):
    """Release H's first apply was refused and its plan could have expired: the same up-<from>-<to> change is found, never refused as
    'unfinished', and planned again."""
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    first, _ = upgrade_run(ws, kit)
    ws.now_ms += 3 * 24 * 3600 * 1000  # days later: the first plan run is long past its 24 h
    again, results = upgrade_run(ws, kit, now=NOW + timedelta(days=3))
    assert results["upgrade change"] == "ALREADY" and again["next"]["plan_run"] > first["next"]["plan_run"] and again["next"]["change"] == first["next"]["change"]


def test_upgrade_says_where_to_open_the_command_center_when_it_cant_read_its_address(ws, kit):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    ws.app_url = {}
    out, results = upgrade_run(ws, kit)
    text = next(r["detail"] for r in out["rows"] if r["step"] == "next")
    assert "open cap-admin from the workspace's Apps page, then Change sets, then " + upgrade_id_of(kit) in text and out["next"]["page"] is None


def test_upgrade_works_on_an_install_with_applied_inputs(ws, kit):
    """An install whose record names an inputs digest: the draft reads that applied folder, where it is."""
    import cap_kit_ops.changes as changes

    at = upgrade_scene(ws, kit)
    tree = {f"config/prod/{n}": ("100644", (inbox(ws) / "config/prod" / n).read_bytes()) for n in bootstrap.INPUT_FILES}
    digest = changes.digest(tree)
    folder = ws.root / CATALOG / "cap_ops" / "inputs" / "prod" / digest
    for path, (_, data) in tree.items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_bytes(data)
    (folder / "INPUTS").write_bytes(changes.manifest(tree))
    ws.files[at] = json.dumps({**json.loads(ws.files[at]), "inputs_digest": digest}).encode()
    upgrade_plan_logs(ws)
    out, results = upgrade_run(ws, kit)
    assert "stopped" not in results, out["rows"][-1]
    body = json.loads((changes_dir(ws) / upgrade_id_of(kit) / "change.json").read_text())
    assert body["base"]["inputs"] == digest == body["tree"]["inputs"] and body["base"]["release"] == FROM and body["tree"]["release"] == kit["anchor"]


def test_upgrade_is_a_mode_the_dropdown_offers_and_check_stays_the_default(ws):
    assert "upgrade" in bootstrap.MODES and bootstrap.MODES[0] == "check"
    widgets = Widgets({})
    bootstrap.make_widgets(SimpleNamespace(widgets=widgets), ws)
    assert widgets.values["mode"] == "check"


# ---------------------------------------------------------------------------------------------------------------------------------
# Release J, the split (why-admin.md, Austin 2026-11-30): the main notebook offers check, install and upgrade with seven widgets; the
# recovery notebook (ops/recovery.py) loads this file from the anchor-checked release and offers the rest; install does prepare's steps
# first; the output leads with three lines.

def cell_with(text: str, path: str = "bootstrap.py") -> str:
    cells = (OPS / path).read_text().split("# COMMAND ----------\n")
    [found] = [c for c in cells if text in c]
    return found


class Bar:
    """dbutils.widgets as a notebook's bar: what's made, what's removed, and whether a cell made any."""

    def __init__(self, names=()):
        self.values = {n: "" for n in names}
        self.made = []
        self.calls = []  # (kind, name, default, choices, label), in order

    def dropdown(self, name, default, choices, label):
        assert default in choices
        self.made.append(name)
        self.calls.append(("dropdown", name, default, tuple(choices), label))
        self.values.setdefault(name, default)

    def text(self, name, default, label):
        self.made.append(name)
        self.calls.append(("text", name, default, None, label))
        self.values.setdefault(name, default)

    def remove(self, name):
        if name not in self.values:
            raise ValueError(f"no widget {name}")
        del self.values[name]

    def get(self, name):
        return self.values[name]


OLD_BAR = ("mode", "catalog", "release", "env", "account", "adopt", "warehouse", "developers", "trace_table", "confirm", "change", "plan_run")


def test_an_import_over_an_older_notebook_ends_with_exactly_the_seven_widgets(monkeypatch):
    import databricks.sdk

    bar = Bar(OLD_BAR)  # what an older release's notebook left in the bar
    exec(cell_with("LEGACY_WIDGETS:\n"), {"dbutils": SimpleNamespace(widgets=bar), "LEGACY_WIDGETS": bootstrap.LEGACY_WIDGETS})
    assert bar.made == []  # the removal cell makes no widget
    client = SimpleNamespace(metastores=SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name="kit_cat")))
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda: client)
    exec(last_cell(2), {"dbutils": SimpleNamespace(widgets=bar), "make_widgets": bootstrap.make_widgets})
    assert sorted(bar.values) == sorted(bootstrap.MAIN_WIDGETS)


def test_the_removal_cell_leaves_a_fresh_bar_alone_and_does_nothing_outside_a_notebook():
    bar = Bar(bootstrap.MAIN_WIDGETS)
    exec(cell_with("LEGACY_WIDGETS:\n"), {"dbutils": SimpleNamespace(widgets=bar), "LEGACY_WIDGETS": bootstrap.LEGACY_WIDGETS})
    assert sorted(bar.values) == sorted(bootstrap.MAIN_WIDGETS) and bar.made == []
    exec(cell_with("LEGACY_WIDGETS:\n"), {"LEGACY_WIDGETS": bootstrap.LEGACY_WIDGETS})  # no dbutils: nothing


def test_the_removal_cell_comes_before_the_widgets_cell_and_removes_only_what_the_main_notebook_no_longer_makes():
    cells = (OPS / "bootstrap.py").read_text().split("# COMMAND ----------\n")
    removal = next(i for i, c in enumerate(cells) if "LEGACY_WIDGETS:\n" in c)
    widgets = next(i for i, c in enumerate(cells) if "make_widgets(globals()" in c)
    assert removal < widgets and not set(bootstrap.LEGACY_WIDGETS) & set(bootstrap.MAIN_WIDGETS)
    assert set(bootstrap.LEGACY_WIDGETS) == set(OLD_BAR) - set(bootstrap.MAIN_WIDGETS)


def test_the_main_notebook_makes_seven_widgets_and_the_recovery_notebook_eleven():
    client = SimpleNamespace(metastores=SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name="kit_cat")))
    main_bar, recovery_bar = Bar(), Bar()
    bootstrap.make_widgets(SimpleNamespace(widgets=main_bar), client)
    bootstrap.make_widgets(SimpleNamespace(widgets=recovery_bar), client, recovery=True)
    assert main_bar.made == list(bootstrap.MAIN_WIDGETS) and len(main_bar.made) == 7
    assert recovery_bar.made == list(bootstrap.MAIN_WIDGETS + bootstrap.RECOVERY_WIDGETS) and "developers" not in recovery_bar.made


@pytest.mark.parametrize("recovery, offered", [(False, ["check", "install", "upgrade"]),
                                                (True, ["check", "prepare", "reopen", "remove", "approve", "apply", "approvals-table", "repin"])])
def test_each_notebook_offers_its_own_modes_and_together_they_are_every_mode(recovery, offered):
    choices = []
    widgets = SimpleNamespace(dropdown=lambda name, default, values, label: choices.extend(values), text=lambda *a: None)
    client = SimpleNamespace(metastores=SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name="c")))
    bootstrap.make_widgets(SimpleNamespace(widgets=widgets), client, recovery=recovery)
    assert choices == offered
    assert sorted(set(bootstrap.MAIN_MODES) | set(bootstrap.RECOVERY_MODES)) == sorted(bootstrap.MODES)


@pytest.mark.parametrize("mode, recovery, says", [
    ("approve", False, "mode 'approve' is the recovery notebook's: import ops/recovery.py from the same release"),
    ("prepare", False, "mode 'prepare' is the recovery notebook's"),
    ("install", True, "mode 'install' is the main notebook's (ops/bootstrap.py): run it there"),
    ("── recovery ──", False, "mode '── recovery ──': it's one of check, install, upgrade"),
    ("nonsense", True, "mode 'nonsense': it's one of check, prepare, reopen"),
])
def test_a_mode_the_notebook_doesnt_offer_stops_before_anything_is_read_or_written(ws, mode, recovery, says):
    out, results = run(ws, mode=mode, recovery=recovery)
    assert results == {"stopped": "STOP"} and says in out["rows"][-1]["detail"], out["rows"]
    assert ws.writes == [] and ws.api_paths == []


def test_the_main_notebook_never_reads_the_recovery_widgets_or_developers(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    out, results = run(ws, mode="install", adopt="should-be-ignored", account="also", developers="someone@example.invalid")
    assert out["catalog"] == CATALOG  # ran; the stray values weren't widgets of this notebook
    ready(ws, kit)
    out, results = run(ws, mode="install", release=kit["anchor"], source=notebook(kit), warehouse="wh1", trace_table=INSTALL_TRACE,
                       confirm=accept_word(kit, trace=INSTALL_TRACE), developers="someone@example.invalid")
    assert f'model_service_users: ["{ADMIN}"]' in (inbox(ws) / "config/prod/kit.yaml").read_text()  # the admin: developers is the app's


# -- install does prepare's steps -------------------------------------------------------------------------------------------------

def first_of(out, step: str) -> str:
    """A step's result in install's first pass (prepare's steps); `results` keeps the last, the second read's."""
    return next(r["result"] for r in out["rows"] if r["step"] == step)


def install_run(ws, kit, **widgets):
    widgets.setdefault("warehouse", "wh1")
    return run(ws, mode="install", release=kit["anchor"], source=notebook(kit), **widgets)


def test_a_first_install_is_one_mode_and_installs(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    out, results = run(ws, mode="install")  # the volume made, the release asked for
    assert first_of(out, "volume") == "DONE" and results["release"] == "TODO" and results["stopped"] == "STOP" and "deploy job" not in results
    ready(ws, kit)
    record_for_after_run(ws, kit)
    out, results = install_run(ws, kit, trace_table=INSTALL_TRACE, confirm=accept_word(kit))
    assert first_of(out, "sp cap-ci") == "DONE" and first_of(out, "input kit.yaml") == "DONE" and results["deploy job"] == "DONE", out["rows"][-1]
    assert results["sp cap-ci"] == "ALREADY" and results["read again"] == "INFO"  # the second read, before the Job
    assert results["deploy result"] == "OK" and "stopped" not in results
    before = [r for r in out["rows"][:out["judged_from"]] if r["result"] == "FIX"]
    assert [r["step"] for r in before] == ["pre-flight 14"]  # cap-ci couldn't read the table until this run granted it
    assert out["summary"]["status"] == "DONE"  # judged on the second read, which found it all in place


def record_for_after_run(ws, kit):
    """cap-deploy's run, faked, finishes the install: its record reads finished on this release once the run has started."""
    real = ws.api

    def api(method, path, query=None, body=None):
        reply = real(method, path, query, body)
        if path == "/api/2.2/jobs/run-now":
            record_for(ws, "finished", kit["anchor"])
        return reply

    ws.api_client = SimpleNamespace(do=api)


@pytest.mark.parametrize("why", ["a trace table in another catalog", "the config's changes"])
def test_an_install_that_stops_for_its_word_makes_no_job_runs_nothing_and_grants_nothing_outside(ws, kit, why):
    trace = OTHER_TRACE if why == "a trace table in another catalog" else INSTALL_TRACE
    ws.known_tables.add(trace)
    ready(ws, kit)
    out, results = install_run(ws, kit, trace_table=trace, confirm="yes")  # a stale word, or none
    assert results["stopped"] == "STOP" and "in confirm" in out["rows"][-1]["detail"]
    assert not [w for w in ws.writes if w[0] in ("job create", "job reset", "run now")]
    assert not [k for k in ws.grants if k[1].startswith("other_catalog")] and "deploy job" not in results
    assert not (inbox(ws) / "config/prod/kit.yaml").exists()
    record_for_after_run(ws, kit)
    out, results = install_run(ws, kit, trace_table=trace, confirm=accept_word(kit, trace=trace))
    assert "stopped" not in results and results["deploy job"] == "DONE" and first_of(out, "input kit.yaml") == "DONE", out["rows"][-1]


def test_an_install_on_a_preview_that_is_off_stops_before_the_job(ws, kit):
    ws.known_tables.add(INSTALL_TRACE)
    ready(ws, kit)
    ws.previews["agent_monitoring"] = False
    out, results = install_run(ws, kit, trace_table=INSTALL_TRACE, confirm=accept_word(kit))
    assert results["stopped"] == "STOP" and "pre-flight 2 (FIX)" in out["rows"][-1]["detail"]
    assert not [w for w in ws.writes if w[0] in ("job create", "job reset", "run now")]


# -- the three lines --------------------------------------------------------------------------------------------------------------

def row(result, step="s", detail="d", fix=""):
    return {"step": step, "result": result, "detail": detail, "fix": fix}


@pytest.mark.parametrize("rows, waiting, status", [
    ([row("OK"), row("STOP", "stopped", "it stopped")], {}, "STOPPED"),
    ([row("FIX"), row("STOP", "stopped", "it stopped")], {"plan_run": 1}, "STOPPED"),  # a stop outranks everything
    ([row("OK"), row("FIX", "pre-flight 2", "off", "turn it on")], {}, "NEEDS YOU"),
    ([row("OK"), row("TODO", "store", "x", "run install")], {}, "NEEDS YOU"),
    ([row("OK"), row("INFO")], {"change": "c", "plan_run": 5, "envelope12": "a" * 12, "changes": 3, "page": "p"}, "NEEDS YOU"),
    ([row("OK"), row("INFO"), row("DONE"), row("ALREADY")], {}, "DONE"),
])
def test_the_status_is_stopped_then_needs_you_then_done(rows, waiting, status):
    result = {"mode": "install", "next": waiting} if waiting else {"mode": "install"}
    assert bootstrap.summary(rows, result)["status"] == status


@pytest.mark.parametrize("bad", ["STOP", "FIX", "TODO"])
def test_done_never_comes_with_anything_to_fix(bad):
    for at in range(3):
        rows = [row("OK"), row("ALREADY"), row("DONE")]
        rows.insert(at, row(bad))
        assert bootstrap.summary(rows, {"mode": "upgrade"})["status"] != "DONE"


def test_an_upgrade_leads_with_three_lines_then_what_needs_you_then_every_row(ws, kit, capsys):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    capsys.readouterr()
    out, results = run(ws, mode="upgrade", release=kit["anchor"], source=notebook(kit))  # release and mode: nothing else set
    lines = capsys.readouterr().out.splitlines()
    cid = upgrade_id_of(kit)
    assert lines[0].startswith(f"NEEDS YOU  Plan run {out['next']['plan_run']} of {cid} is ready: 1 change(s), envelope ")
    assert lines[1] == "NEXT       Open cap-admin, check the plan, then approve and apply it there."
    assert lines[2] == f"LINK       https://cap-admin-1234.example.invalid/change-sets/{cid}"
    assert lines[3] == "" and lines[4] == "Needs you: nothing." and lines[6].startswith("Every row (")
    assert out["summary"] == {"status": "NEEDS YOU", "what": lines[0][11:], "next": lines[1][11:], "link": lines[2][11:]}


def test_a_stop_leads_with_its_own_words_and_every_row_that_needs_you_is_printed_in_full(ws, kit, capsys):
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    ws.previews["agent_monitoring"] = False
    ws.explicit_previews -= {"governed_vibe_coding"}  # a Beta preview on by default only: an INFO the person reads too
    capsys.readouterr()
    out, results = run(ws, mode="upgrade", release=kit["anchor"], source=notebook(kit))
    lines = capsys.readouterr().out.splitlines()
    stop = out["rows"][-1]["detail"]
    assert lines[0] == f"STOPPED    {stop}" and lines[1] == "NEXT       Do what the line above says, then Run all again." and lines[2] == "LINK       -"
    needs = lines[lines.index(next(x for x in lines if x.startswith("Needs you ("))) + 1:lines.index(next(x for x in lines if x.startswith("Every row (")))]
    shown = "\n".join(needs)
    assert "FIX      pre-flight 2: preview 'Title of agent_monitoring'" in shown and "INFO     pre-flight 2: preview 'Title of governed_vibe_coding'" in shown
    assert f"STOP     stopped: {stop}" in shown


def test_check_leads_with_its_banner_then_the_three_lines(ws, kit, capsys):
    ready(ws, kit)
    capsys.readouterr()
    out, _ = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    lines = capsys.readouterr().out.splitlines()
    assert lines[0] == out["banner"] and lines[1].startswith("NEEDS YOU  ") and lines[2].startswith("NEXT       ") and lines[3].startswith("LINK ")


def test_the_bar_for_an_upgrade_is_two_widgets_set_one_pasted_and_three_lines(ws, kit, capsys):
    """Austin's measure (why-admin.md): an upgrade sets mode and release and pastes one value; three lines come before any table."""
    upgrade_scene(ws, kit)
    upgrade_plan_logs(ws)
    capsys.readouterr()
    set_by_person = {"mode": "upgrade", "release": kit["anchor"]}
    out, results = run(ws, source=notebook(kit), **set_by_person)
    lines = capsys.readouterr().out.splitlines()
    assert "stopped" not in results and len(set_by_person) == 2 and lines.index("") == 3


# -- the recovery notebook --------------------------------------------------------------------------------------------------------

_rspec = importlib.util.spec_from_file_location("recovery_notebook", OPS / "recovery.py")
recovery = importlib.util.module_from_spec(_rspec)
_rspec.loader.exec_module(recovery)


def test_the_recovery_notebook_is_databricks_notebook_source_with_the_same_sdk_pin_and_ships_in_the_release(kit):
    text = (OPS / "recovery.py").read_text()
    assert text.startswith("# Databricks notebook source\n")
    assert re.findall(r"^# MAGIC %pip install -q (databricks-sdk==[0-9.]+)$", text, re.M) == [bootstrap.SDK_PIN]
    assert (kit["release"] / bootstrap.RECOVERY_NOTEBOOK).read_text() == text and recovery.BOOTSTRAP == bootstrap.NOTEBOOK
    assert recovery.CATALOG.pattern == bootstrap.NAME


def stored(ws, kit) -> Path:
    prepared(ws, kit)
    return inbox(ws)


def test_the_recovery_notebook_loads_the_releases_own_bootstrap_from_the_stored_zip(ws, kit):
    volume = stored(ws, kit)
    module = recovery.bootstrap_of(volume, kit["anchor"])
    assert module.RECOVERY_MODES == bootstrap.RECOVERY_MODES and module.NOTEBOOK == "ops/bootstrap.py" and hasattr(module, "main")


def test_the_recovery_notebook_finds_an_uploaded_zip_by_its_anchor_when_none_is_stored(ws, kit):
    ready(ws, kit)  # uploaded, not stored
    assert hasattr(recovery.bootstrap_of(inbox(ws), kit["anchor"]), "main")


def rezip(src: Path, out: Path, edit=None, extra=()) -> Path:
    with zipfile.ZipFile(src) as z, zipfile.ZipFile(out, "w") as w:
        for name in z.namelist():
            data = z.read(name)
            w.writestr(name, edit(name, data) if edit else data)
        for name, data in extra:
            w.writestr(name, data)
    return out


def test_the_recovery_notebook_refuses_a_bootstrap_its_manifest_doesnt_list(ws, kit, tmp_path):
    volume = tmp_path / "releases"
    volume.mkdir()
    rezip(kit["zip"], volume / "cap-kit-x.zip", edit=lambda n, d: d + b"\n# changed\n" if n == "ops/bootstrap.py" else d)
    with pytest.raises(recovery.Refused, match="isn't the one its MANIFEST lists"):
        recovery.bootstrap_of(volume, kit["anchor"])


def test_the_recovery_notebook_refuses_a_duplicate_bootstrap_entry(ws, kit, tmp_path):
    volume = tmp_path / "releases"
    volume.mkdir()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # zipfile warns of the duplicate name
        rezip(kit["zip"], volume / "cap-kit-x.zip", extra=[("ops/bootstrap.py", b"print('another')\n")])
    with pytest.raises(recovery.Refused, match="don't list ops/bootstrap.py exactly once"):
        recovery.bootstrap_of(volume, kit["anchor"])


@pytest.mark.parametrize("second", ["the same line", "another hash"])
def test_the_recovery_notebook_refuses_a_manifest_that_lists_bootstrap_on_two_lines(ws, kit, tmp_path, second):
    """The anchor vouches for MANIFEST as it is, so a release built with ops/bootstrap.py on two lines hashes to its own anchor: two
    lines are refused even when both name the same bytes."""
    volume = tmp_path / "releases"
    volume.mkdir()
    with zipfile.ZipFile(kit["zip"]) as z:
        manifest = z.read(recovery.MANIFEST).decode()
    line = next(x for x in manifest.splitlines() if x.endswith(" " + recovery.BOOTSTRAP))
    mode, sha, path = line.split(" ", 2)
    extra = line if second == "the same line" else f"{mode} {'0' * 64} {path}"
    doubled = (manifest.rstrip("\n") + "\n" + extra + "\n").encode()
    rezip(kit["zip"], volume / "cap-kit-x.zip", edit=lambda n, d: doubled if n == recovery.MANIFEST else d)
    with pytest.raises(recovery.Refused, match="don't list ops/bootstrap.py exactly once"):
        recovery.bootstrap_of(volume, hashlib.sha256(doubled).hexdigest())


def test_the_recovery_notebook_loads_nothing_for_another_anchor_a_link_or_a_bad_anchor(ws, kit, tmp_path):
    volume = tmp_path / "releases"
    volume.mkdir()
    shutil.copy(kit["zip"], tmp_path / "elsewhere.zip")
    (volume / "linked.zip").symlink_to(tmp_path / "elsewhere.zip")
    with pytest.raises(recovery.Refused, match="no zip in"):
        recovery.bootstrap_of(volume, kit["anchor"])  # only a link to it: never read
    shutil.copy(kit["zip"], volume / "cap-kit-x.zip")
    with pytest.raises(recovery.Refused, match="no zip in"):
        recovery.bootstrap_of(volume, "f" * 64)
    with pytest.raises(recovery.Refused, match="64 lowercase hex"):
        recovery.bootstrap_of(volume, kit["anchor"][:12])


class Exited(Exception):
    pass


def run_cells(path: Path, dbutils, client, volumes: Path) -> tuple[list[list[str]], dict, list[list[tuple]]]:
    """A notebook's cells run in order in one namespace, as Run all does, with the widgets made by each cell recorded. Returns the
    widgets each cell made for the first time, the exit value, and each cell's widget calls."""
    import databricks.sdk

    cells = path.read_text().split("# COMMAND ----------\n")
    space = {"__name__": "notebook", "dbutils": dbutils}
    made, before, exit_value, calls = [], set(), {}, []

    def exit_(value):
        exit_value["v"] = json.loads(value)
        raise Exited()

    dbutils.notebook = SimpleNamespace(exit=exit_, entry_point=None)
    real = databricks.sdk.WorkspaceClient
    databricks.sdk.WorkspaceClient = lambda: client
    try:
        for cell in cells:
            if cell.lstrip().startswith("# MAGIC"):
                made.append([])
                calls.append([])
                continue
            start = len(dbutils.widgets.calls)
            if "VOLUMES" in space:
                space["VOLUMES"] = volumes  # the test's volumes, once the code cell defined the name
            try:
                exec(compile(cell, str(path), "exec"), space)
            except Exited:
                pass
            now = set(dbutils.widgets.values)
            made.append(sorted(now - before))
            calls.append(dbutils.widgets.calls[start:])
            before = now
    finally:
        databricks.sdk.WorkspaceClient = real
    return made, exit_value.get("v", {}), calls


def test_the_recovery_notebook_makes_every_widget_before_the_cell_that_exits_and_runs_the_releases_main(ws, kit):
    """Clean room 4a: widgets made only inside the cell that ends with exit never reached the bar. The recovery notebook makes its two
    first widgets in a cell of their own, the release's widgets in the loader's cell, and none in the run cell."""
    stored(ws, kit)
    bar = Bar()
    bar.values.update({"release": kit["anchor"], "catalog": CATALOG, "mode": "check", "warehouse": "wh1"})  # what the person typed
    made, out, _ = run_cells(OPS / "recovery.py", SimpleNamespace(widgets=bar), ws, ws.root)
    code = [m for m in made if m is not None]
    assert code[-1] == [] and set(bootstrap.MAIN_WIDGETS + bootstrap.RECOVERY_WIDGETS) <= set(bar.values)  # the exit cell made none
    results = {r["step"]: r["result"] for r in out["rows"]}
    assert results["notebook"] == "INFO" and out["mode"] == "check"  # no notebook path in a test: the self-check says it couldn't read
    assert out["summary"]["status"] in ("NEEDS YOU", "DONE")
    bar.values["mode"] = "approve"  # a recovery mode: the run cell runs the release's main as the recovery notebook
    made, out, _ = run_cells(OPS / "recovery.py", SimpleNamespace(widgets=bar), ws, ws.root)
    assert "is the recovery notebook's" not in out["rows"][-1]["detail"] and out["mode"] == "approve"


def test_the_recovery_notebooks_cells_make_the_widgets_make_widgets_makes_in_its_order_before_the_exit_cell(ws, kit):
    """The bar the person fills is the one main reads: the loader's cell makes exactly what make_widgets(recovery=True) makes (names,
    kinds, defaults, choices, labels, order), the widgets cell's two are the same widgets as make_widgets' own, both cells come before
    the one cell that exits, and that cell asks for nothing the cells before it didn't make."""
    stored(ws, kit)
    bar = Bar()
    bar.values.update({"release": kit["anchor"], "catalog": CATALOG})
    made, out, calls = run_cells(OPS / "recovery.py", SimpleNamespace(widgets=bar), ws, ws.root)
    want = Bar()
    bootstrap.make_widgets(SimpleNamespace(widgets=want), ws, recovery=True)
    cells = (OPS / "recovery.py").read_text().split("# COMMAND ----------\n")
    assert [i for i, c in enumerate(cells) if "notebook.exit(" in c] == [len(cells) - 1] and out["mode"] == "check"
    first, loader, run_cell = calls[-3], calls[-2], calls[-1]
    assert [c[1] for c in first] == ["release", "catalog"] and set(first) <= set(want.calls)
    assert loader == want.calls and [c[1] for c in loader] == list(bootstrap.MAIN_WIDGETS + bootstrap.RECOVERY_WIDGETS)
    assert ("dropdown", "mode", "check", tuple(bootstrap.RECOVERY_MODES), "Mode") in loader
    assert set(bar.values) == set(bootstrap.MAIN_WIDGETS + bootstrap.RECOVERY_WIDGETS) and made[-1] == []
    assert set(run_cell) <= set(first + loader) and not any(calls[:-3])


def test_the_recovery_notebook_on_a_first_run_makes_its_two_widgets_and_stops_saying_why(ws):
    bar = Bar()
    made, out, _ = run_cells(OPS / "recovery.py", SimpleNamespace(widgets=bar), ws, ws.root)
    assert set(bar.values) == {"release", "catalog"} and out["summary"]["status"] == "STOPPED"
    assert "type the release's anchor in release" in out["summary"]["what"]


def test_the_bootstrap_notebook_makes_every_widget_before_the_cell_that_exits(monkeypatch):
    """The same rule for the main notebook: the widgets cell makes every widget main reads, so main's own call makes none."""
    bar = Bar(OLD_BAR)
    client = SimpleNamespace(metastores=SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name="kit_cat")))
    import databricks.sdk
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda: client)
    exec(cell_with("LEGACY_WIDGETS:\n"), {"dbutils": SimpleNamespace(widgets=bar), "LEGACY_WIDGETS": bootstrap.LEGACY_WIDGETS})
    exec(last_cell(2), {"dbutils": SimpleNamespace(widgets=bar), "make_widgets": bootstrap.make_widgets})
    before = set(bar.values)
    bootstrap.make_widgets(SimpleNamespace(widgets=bar), client)  # what main does in the exit cell
    assert set(bar.values) == before == set(bootstrap.MAIN_WIDGETS)


def test_the_recovery_notebook_refuses_a_catalog_that_isnt_a_name(ws):
    bar = Bar()
    bar.values.update({"release": "a" * 64, "catalog": "a.b"})
    with pytest.raises(recovery.Refused, match="letters, digits and underscores"):
        recovery.load(SimpleNamespace(widgets=bar), ws, ws.root)


def test_the_recovery_notebook_checks_itself_against_ops_recovery_py(ws, kit):
    stored(ws, kit)
    bar = Bar()
    bar.values.update({"release": kit["anchor"], "catalog": CATALOG, "mode": "check", "warehouse": "wh1"})
    module = recovery.load(SimpleNamespace(widgets=bar), ws, ws.root)
    own = (kit["release"] / bootstrap.RECOVERY_NOTEBOOK).read_text()
    out = module.main(SimpleNamespace(widgets=bar), ws, volumes=ws.root, own_source=lambda: own, recovery=True)
    assert next(r for r in out["rows"] if r["step"] == "notebook")["detail"].endswith("ops/recovery.py")
    out = module.main(SimpleNamespace(widgets=bar), ws, volumes=ws.root, own_source=lambda: notebook(kit), recovery=True)
    assert out["rows"][-1]["result"] == "STOP" and "isn't this release's ops/recovery.py" in out["rows"][-1]["detail"]


# -- no dead ends: the main notebook never sends a person to a mode or widget it doesn't have -------------------------------------

RECOVERY_ONLY_FUNCTIONS = {"reopen", "remove", "approve", "apply", "approvals_table", "repin", "removed", "ended_removal", "removal_ready"}
DEAD_ENDS = [re.compile(r"\bmode (prepare|reopen|remove|approve|apply|approvals-table|repin)\b"),
             re.compile(r"\b(run|with) (prepare|reopen|remove|approve|apply|approvals-table|repin)\b"),
             re.compile(r"\b(prepare|reopen|remove|approvals-table|repin) again\b"),
             re.compile(r"\b(account|adopt|change|plan_run) widget\b"), re.compile(r"\bin (account|adopt)\b")]


def printed_texts(path: Path) -> list[tuple[str, int, str]]:
    """Every string literal the notebook can print, with the function it's in: docstrings and comments left out, f-strings and adjacent
    literals joined (an f-string's fields as {})."""
    import ast

    def text(node) -> str:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value
        if isinstance(node, ast.JoinedStr):
            return "".join(v.value if isinstance(v, ast.Constant) else "{}" for v in node.values)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            return text(node.left) + text(node.right)
        return ""

    found = []

    def walk(function: str, node) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.FunctionDef):
                walk(child.name, child)
            elif isinstance(child, ast.Expr) and isinstance(child.value, ast.Constant):
                continue  # a docstring
            elif isinstance(child, (ast.Constant, ast.JoinedStr, ast.BinOp)) and text(child):
                found.append((function, child.lineno, text(child)))
            else:
                walk(function, child)

    walk("<module>", ast.parse(path.read_text()))
    return found


def test_the_main_notebook_never_names_a_mode_or_widget_it_doesnt_have_unless_it_names_the_recovery_notebook():
    dead = [(f, line, s) for f, line, s in printed_texts(OPS / "bootstrap.py") if f not in RECOVERY_ONLY_FUNCTIONS and "recovery" not in s
            and any(p.search(s) for p in DEAD_ENDS)]
    assert dead == []


def test_the_dead_end_scan_finds_one():
    """The scan itself: each kind of dead end it refuses, and the words that pass."""
    for bad in ("Run with mode prepare.", "type it in the adopt widget", "then run reopen", "run approvals-table again", "use it with approve"):
        assert any(p.search(bad) for p in DEAD_ENDS), bad
    for fine in ("run install again", "run it again", "set mode = upgrade", "the recovery notebook's prepare"):
        assert "recovery" in fine or not any(p.search(fine) for p in DEAD_ENDS), fine


def first_cell_text(path: Path) -> str:
    """A notebook's first cell as a reader sees it: the markdown prefix gone, and the lines run together."""
    return re.sub(r"\s+", " ", re.sub(r"# MAGIC ?", "", path.read_text().split("# COMMAND ----------\n")[0]))


def test_the_first_cell_says_what_the_kit_is_how_long_it_takes_and_what_it_wont_do_and_the_recovery_header_points_to_start_here():
    """A newcomer reads the bootstrap notebook's first cell before anything: the pointer to docs/start-here.md, what the kit is, what
    they'll do (the time is start-here's own, so the two can't disagree) and what the notebook won't do, all above the pinned sentence
    about the admin steps. "What it won't do" says what the notebook really does first (it makes the release store, then verifies the
    release and runs its checks, then everything else), and never promises that nothing can go wrong. The recovery notebook's header
    carries the same pointer."""
    first = first_cell_text(OPS / "bootstrap.py")
    order = ["New to the kit? Read `docs/start-here.md`", "What this is.", "What you'll do.", "What it won't do.",
             "This notebook does only the steps"]
    where = [first.index(p) for p in order]
    assert where == sorted(where)
    assert "about 25 minutes of your time" in first
    assert "about 25 minutes of your time" in re.sub(r"\s+", " ", (REPO / "docs/start-here.md").read_text())
    for said in ("before it creates anything beyond the folder that holds the zip", "never shows or asks for a secret",
                 "only when every check passes", "its last line says what to do next"):
        assert said in first, said
    assert "go wrong" not in first and "nothing can" not in first
    assert "docs/start-here.md" in first_cell_text(OPS / "recovery.py")


def test_the_first_cell_says_why_it_needs_an_admin_and_the_docs_say_the_same():
    why = "does only the steps that need a workspace, metastore or account admin"
    assert why in (OPS / "bootstrap.py").read_text().split("# COMMAND ----------\n")[0]
    for doc in ("docs/quickstart.md", "docs/admin-playbook.md"):
        assert why in (REPO / doc).read_text().replace("\n", " "), doc


# ---------------------------------------------------------------------------
# own_source() serverless REPL context fallback (one-command first install)
# ---------------------------------------------------------------------------

def _legacy_dbutils(path):
    opt = SimpleNamespace(get=lambda: path)
    ctx = SimpleNamespace(notebookPath=lambda: opt)
    nb = SimpleNamespace(getContext=lambda: ctx)
    ep = SimpleNamespace(getDbutils=lambda: SimpleNamespace(notebook=lambda: nb))
    return SimpleNamespace(notebook=SimpleNamespace(entry_point=ep))


def _export_client(files: dict[str, str], *, fail: bool = False):
    exported: list[str] = []

    def export(path, format=None):
        exported.append(path)
        if fail or path not in files:
            raise RuntimeError("export failed")
        return SimpleNamespace(content=base64.b64encode(files[path].encode()).decode())

    return SimpleNamespace(workspace=SimpleNamespace(export=export), exported=exported)


def test_own_source_prefers_dbruntime_repl_context_path(monkeypatch):
    """On serverless runtimes without JVM entry_point, own_source reads dbruntime.databricks_repl_context.get_context().notebookPath."""
    path = "/Users/admin@example.invalid/cap-bootstrap-abc123"
    fake_dbruntime = types.ModuleType("dbruntime")
    fake_repl = types.ModuleType("dbruntime.databricks_repl_context")
    fake_repl.get_context = lambda: SimpleNamespace(notebookPath=path)
    fake_dbruntime.databricks_repl_context = fake_repl
    monkeypatch.setitem(sys.modules, "dbruntime", fake_dbruntime)
    monkeypatch.setitem(sys.modules, "dbruntime.databricks_repl_context", fake_repl)

    client = _export_client({path: "# Databricks notebook source\nprint('ok')\n"})
    # dbutils has no entry_point at all — only REPL context can supply the path.
    got = bootstrap.own_source(SimpleNamespace(), client)
    assert got == "# Databricks notebook source\nprint('ok')\n"
    assert client.exported == [path]


def test_own_source_falls_back_to_legacy_entry_point_when_repl_context_unavailable_or_non_absolute(monkeypatch):
    """When dbruntime is absent or returns None / non-absolute path, own_source falls back to legacy dbutils entry_point."""
    legacy_path = "/Users/admin@example.invalid/cap-bootstrap-legacy"
    fake_dbruntime = types.ModuleType("dbruntime")
    fake_repl = types.ModuleType("dbruntime.databricks_repl_context")
    fake_repl.get_context = lambda: SimpleNamespace(notebookPath="relative/not-absolute.py")
    fake_dbruntime.databricks_repl_context = fake_repl
    monkeypatch.setitem(sys.modules, "dbruntime", fake_dbruntime)
    monkeypatch.setitem(sys.modules, "dbruntime.databricks_repl_context", fake_repl)

    client = _export_client({legacy_path: "# legacy source\n"})
    got = bootstrap.own_source(_legacy_dbutils(legacy_path), client)
    assert got == "# legacy source\n"
    assert client.exported == [legacy_path]


def test_own_source_returns_none_when_both_contexts_fail_or_export_errors(monkeypatch):
    """If neither context provides an absolute workspace path or export raises, own_source returns None cleanly."""
    fake_dbruntime = types.ModuleType("dbruntime")
    fake_repl = types.ModuleType("dbruntime.databricks_repl_context")
    fake_repl.get_context = lambda: SimpleNamespace(notebookPath=None)
    fake_dbruntime.databricks_repl_context = fake_repl
    monkeypatch.setitem(sys.modules, "dbruntime", fake_dbruntime)
    monkeypatch.setitem(sys.modules, "dbruntime.databricks_repl_context", fake_repl)

    client = _export_client({"/Users/a/nb": "src"})
    assert bootstrap.own_source(SimpleNamespace(), client) is None
    assert client.exported == []

    # Export failure also returns None without raising.
    bad_client = _export_client({}, fail=True)
    assert bootstrap.own_source(_legacy_dbutils("/Users/a/nb"), bad_client) is None
    assert bad_client.exported == ["/Users/a/nb"]


def test_own_source_matches_or_flags_notebook_through_same_notebook(monkeypatch, kit):
    """End-to-end check: exported source via REPL context passes same_notebook() when matching and fails when stale."""
    path = "/Users/admin@example.invalid/cap-bootstrap-test"
    fake_dbruntime = types.ModuleType("dbruntime")
    fake_repl = types.ModuleType("dbruntime.databricks_repl_context")
    fake_repl.get_context = lambda: SimpleNamespace(notebookPath=path)
    fake_dbruntime.databricks_repl_context = fake_repl
    monkeypatch.setitem(sys.modules, "dbruntime", fake_dbruntime)
    monkeypatch.setitem(sys.modules, "dbruntime.databricks_repl_context", fake_repl)

    expected = notebook(kit)
    assert bootstrap.same_notebook(bootstrap.own_source(SimpleNamespace(), _export_client({path: expected})), kit["release"])
    assert not bootstrap.same_notebook(
        bootstrap.own_source(SimpleNamespace(), _export_client({path: expected + "\n# edited\n"})), kit["release"]
    )
