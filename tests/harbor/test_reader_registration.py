"""Reader registration through SDK 0.168.0 with in-memory metadata and no external clients."""

import hashlib
import io
import json
import logging
import sys
import time
import traceback
from copy import deepcopy
from types import SimpleNamespace as NS
from uuid import UUID

import databricks.sdk
import pytest
import yaml
from databricks.sdk.errors import NotFound, PermissionDenied, ResourceAlreadyExists
from databricks.sdk.service import catalog, iam, jobs, sql

import cap_kit_evals
from conftest import REPO
from cap_harbor import reader_controller as controller, reader_policy as policy, reader_registration as registration

NOW = 1_800_000_000
RUN = "9007199254740993"
OWNER = "Reviewer@example.invalid"
LEFT, RIGHT, CI, EVAL, TRIAL, PROBE = (str(UUID(int=i)) for i in range(1, 7))
WH = "abcdef0123456789"
PACKET = f"/Volumes/kit/cap_evals/study_config/reader-registration-{RUN}.json"
OPEN_DIR = "/Volumes/kit/cap_ops/inputs/_studio_readers/prod/registration-open"
MARKER = f"{OPEN_DIR}/{RUN}.json"
PINS = "/Volumes/kit/cap_ops/releases/config/prod/identities.json"
PROFILE = "/Volumes/kit/cap_ops/inputs/_studio_readers/prod/profiles/example.json"
SCIM = "/api/2.0/preview/scim/v2/"
GROUPS = "/api/2.0/account/scim/v2/Groups"
UC = "/api/2.1/unity-catalog/"
JOB = "cap-studio-reader-register"
SCRIPT = "evals/harbor/cap_harbor/reader_registration.py"
ACCESS = "cap-studio-reader-access"
CONTROLLER = "evals/harbor/cap_harbor/reader_controller.py"
WHEEL = "/Volumes/kit/cap_evals/evals_code/.internal/cap_kit_evals-0.1.0+123456789abc-py3-none-any.whl"
STORE = str(UUID(int=998))
GRADING = {"table_id": "c77c6e7c-16ef-4e79-b45b-518eb50f90af"}
PRIVATE = "private-synthetic-response"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")


def sha(blob):
    return hashlib.sha256(blob).hexdigest()


def receipt(opened=NOW):
    return encode({"version": 1, "workspace_id": "123", "catalog": "kit", "env": "prod", "warehouse_id": WH,
                   "job": "77", "run": RUN, "opened_at": opened, "expires_at": opened + 150})


class History:
    def __init__(self, rows):
        self.rows = rows

    def where(self, predicate):
        assert predicate.startswith("version = ")
        version = int(predicate.split()[-1])
        self.rows = [r for r in self.rows if r["version"] == version]
        return self

    def selectExpr(self, *fields):
        assert "unix_millis(timestamp) AS committed_ms" in fields
        return self

    def limit(self, count):
        assert count == 2
        self.rows = self.rows[:count]
        return self

    def collect(self):
        return self.rows


class World:
    """Only the readiness marker and create-only profile are writable by the Job."""

    def __init__(self, harness="codex"):
        self.now = NOW
        self._cfg = self.config = NS(auth_type="runtime", workspace_id="123", host="https://workspace.example.invalid")
        self.api_client = self
        self.jobs = jobs.JobsAPI(self)
        self.groups = iam.GroupsAPI(self)
        self.service_principals = iam.ServicePrincipalsAPI(self)
        self.warehouses = sql.WarehousesAPI(self)
        self.ai_gateway = catalog.AiGatewayAPI(self)
        self.metastores = catalog.MetastoresAPI(self)
        self.assignment = {"workspace_id": 123, "metastore_id": STORE}
        self.store = {"metastore_id": STORE, "owner": "independent"}
        self.metastore_reads = []
        self.direct_metastore_reads = []
        self.current_user = iam.CurrentUserAPI(self)
        self.workspace = NS(download=self.install_record)
        self.files = self
        self.user = {"userName": OWNER, "id": "57", "active": True}
        self.account_user = dict(self.user)
        self.admins = {"displayName": "admins", "id": "222", "members": [{"value": "57", "$ref": "Users/57"}]}
        self.data_group = {"displayName": "Original Readers", "id": "911", "entitlements": [{"value": "databricks-sql-access"}]}
        self.approvers = {"displayName": "cap-approvers-123-prod", "id": "333",
                          "members": [{"value": "57", "$ref": "Users/57"}]}
        self.pins = {"environment": "prod", "approvers_group": {"id": "333", "name": "cap-approvers-123-prod"},
                     "service_principals": {"cap-" + n: {"application_id": app, "id": str(i)}
                                            for i, (n, app) in enumerate(
                                                [("ci", CI), ("eval", EVAL), ("trial", TRIAL), ("probe", PROBE)], 10)}}
        self.me = {"userName": CI}
        self.writes, self.reads, self.queries = [], [], []
        self.marker_ops = []
        self.on_open = self.deliver
        self.listed = [{"job_id": 77}]
        self.access_listed = [{"job_id": 79}]
        self.argv = ["--run", RUN, "--kit-folder", "/Workspace/Users/controller/kit", "--catalog", "kit",
                     "--env", "prod", "--warehouse", WH, "--ci-id", CI, "--eval-id", EVAL, "--trial-id", TRIAL,
                     "--codex", "81", "--claude", "82"]
        self.args = registration.build_parser().parse_args(self.argv)
        wheel = {"package_name": "cap_kit_evals", "entry_point": "run",
                 "parameters": [SCRIPT, "--run", "{{job.run_id}}", *self.argv[2:]]}
        self.configured = {"task_key": "register", "environment_key": "registration", "max_retries": 0,
                           "disable_auto_optimization": True, "python_wheel_task": wheel}
        spec = {"environment_version": "4", "dependencies": ["databricks-sdk==0.168.0", "PyYAML==6.0.3", WHEEL]}
        self.job = {"job_id": 77, "run_as_user_name": CI, "settings": {
            "name": JOB, "max_concurrent_runs": 1, "tasks": [self.configured],
            "environments": [{"environment_key": "registration", "spec": spec}]}}
        self.lifecycle_task = {**deepcopy(self.configured), "task_key": "manage", "environment_key": "controller",
                               "max_retries": 1}
        self.lifecycle_task["python_wheel_task"]["parameters"][0] = CONTROLLER
        self.access = {"job_id": 79, "run_as_user_name": CI, "settings": {
            "name": ACCESS, "max_concurrent_runs": 1, "tasks": [self.lifecycle_task],
            "environments": [{"environment_key": "controller", "spec": deepcopy(spec)}],
            "trigger": {"pause_status": "UNPAUSED", "file_arrival": {"url": policy.inbox("kit") + "/"}}}}
        self.deployment = {"job_id": 78, "run_as_user_name": CI, "settings": {
            "name": "cap-deploy-prod", "tags": {"cap_kit": "bootstrap"},
            "tasks": [{"task_key": "cap_deploy", "python_wheel_task": {
                "package_name": "cap_kit_ops", "entry_point": "run",
                "parameters": ["--env", "prod", "--config", "/Volumes/kit/cap_ops/releases/config/prod",
                               "--approvers-group", "333"]}}]}}
        self.managing = {**deepcopy(self.configured), "run_id": 443, "attempt_number": 0, "status": {"state": "RUNNING"}}
        self.run = {"run_id": int(RUN), "run_type": "JOB_RUN", "job_id": 77, "trigger": "ONE_TIME",
                    "status": {"state": "RUNNING"}, "attempt_number": 0, "creator_user_name": CI,
                    "tasks": [self.managing], "repair_history": [{"type": "ORIGINAL"}]}
        codex = harness == "codex"
        self.runner = {"job_id": 81 if codex else 82, "run_as_user_name": EVAL, "settings": {
            "name": "cap-harbor-codex" if codex else "cap-harbor-regression",
            "tasks": [{"task_key": "harbor", "python_wheel_task": {
                **wheel, "parameters": ["evals/harbor/harbor_job.py", "--trial-client-id", TRIAL]}}]}}
        self.leaf = "coding_astra" if codex else "coding_default"
        self.model = "kit.cap_gateway." + self.leaf
        self.model_group = {"displayName": "cap-study-model-123-prod-" + self.leaf, "id": "88", "members": []}
        self.workspace_group = dict(self.model_group, meta={"resourceType": "Group"})
        self.group_assignment = {"principal": {"principal_id": 88, "group_name": self.model_group["displayName"]},
                                 "permissions": ["USER"]}
        self.model_owner = CI
        self.warehouse = {"id": WH, "name": "cap-evals"}
        self.acl = [{"user_name": OWNER, "all_permissions": [{"permission_level": "IS_OWNER"}]},
                    {"group_name": self.model_group["displayName"], "all_permissions": [{"permission_level": "CAN_USE"}]}]
        self.direct = {("model_service/" + self.model, key): ["EXECUTE"] for key in (self.model_group["displayName"], EVAL)}
        self.effective = {}
        self.principals = {
            str(i): {"id": str(i), "applicationId": app, "active": True, "displayName": label,
                     "entitlements": [{"value": "workspace-access"}, {"value": "databricks-sql-access"}]}
            for i, (app, label) in enumerate(((LEFT, "Original"), (RIGHT, "Modeled")), 41)
        }
        self.profile = {
            "version": 1, "workspace_id": "123", "warehouse_id": WH, "study_id": "example",
            "suite": "envs/prod/suites/reused.yaml", "model": ("openai/" if codex else "anthropic/") + self.model,
            "expires_at": NOW + 7200, "minutes": 30, "protected": ["hidden.answers.key"],
            "readers": [{"label": p["displayName"], "application_id": p["applicationId"], "domain": "tools",
                         "tables": [p["displayName"].lower() + ".sales.orders"]} for p in self.principals.values()]}
        self.packet = {"version": 1, "run": RUN, "revision": 4, "owner": sha(OWNER.encode()), "profile": self.profile}
        self.blobs = {}
        self.approve()
        self.commit = {"version": 29, "userName": OWNER, "userId": "57", "operation": "WRITE",
                       "operationParameters": {"mode": "Append"}, "committed_ms": NOW * 1000}
        self.commits = [self.commit, {**self.commit, "version": 30, "userName": "unrelated"}]
        self.study = {"study_id": "example", "revision_num": 4, "owner_user": OWNER,
                      "status": "draft", "study_lock_digest": None,
                      "claims_matrix_json": json.dumps({"suite_name": self.profile["suite"]}),
                      "value_card_json": '{"claims":[{"pre_registered_claim":"better"}]}', "arms_plan_json": None,
                      "purpose_brief_json": json.dumps({"execution": {"kind": "data", "verification": "live_workspace",
                                                                    "harness": harness}})}
        self.revisions = [self.study, {**self.study, "revision_num": 3}]
        self.install()

    def approve(self, raw=None):
        self.pending = encode(self.packet) if raw is None else raw
        digest = sha(self.pending)
        self.audit = {"action_id": digest, "clicked_at": self.now, "clicked_by": OWNER,
                      "action_name": "register_studio_readers", "target_resource": "studio-reader-registration",
                      "params_sha256": digest, "params_summary": "one reader registration",
                      "confirm_token_id": digest, "status": "approved", "version": 29}
        self.actions = [self.audit]

    def deliver(self):
        # The operator's app can create the packet only while the marker is visible.
        if MARKER not in self.blobs or PACKET in self.blobs:
            pytest.fail("decision delivered outside its own registration window")
        self.blobs[PACKET] = self.pending

    def install(self, *, killed=False, enabled=True):
        agent = "CODING_AGENT_CODEX" if self.leaf == "coding_astra" else "CODING_AGENT_CLAUDE_CODE"
        settings = {"agent": agent, "config": {"models": {"model_services": [self.model]}}}
        documents = {
            "config/prod/kit.yaml": ('catalog: "kit"\nworkspace_id: "123"\nterraform:\n  model_service_users: []\n'
                                     '  study_reader_model_services: ' + json.dumps([self.leaf] if enabled else []) + "\n").encode(),
            "config/prod/kill-switch.json": encode({"killed_model_services": [self.leaf] if killed else []}),
            "config/prod/coding-agent-config.json": encode({"enabled_agents": [settings]}),
        }
        documents["INPUTS"] = "".join(f"100644 {sha(v)} {k}\n" for k, v in documents.items()).encode()
        digest = sha(documents["INPUTS"])
        self.blobs.update({"/Volumes/kit/cap_ops/inputs/prod/" + digest + "/" + k: v for k, v in documents.items()})
        self.record = {"status": "finished", "environment": "prod", "inputs_digest": digest}

    def install_record(self, path, *, format):
        assert path == "/Workspace/Users/controller/kit/.cap-deploy/install.json"
        return io.BytesIO(encode(self.record))

    def get_workspace_id(self):
        return 123

    def download(self, path):
        self.reads.append(path)
        if path == PINS:
            return NS(contents=io.BytesIO(encode(self.pins)))
        if path not in self.blobs:
            if path not in (PACKET, PROFILE, MARKER):
                pytest.fail("unexpected volume read")
            raise NotFound()
        return NS(contents=io.BytesIO(self.blobs[path]))

    def create_directory(self, path):
        if path == OPEN_DIR:
            self.marker_ops.append("directory")
            return
        self.writes.append(path)
        if path != PROFILE.rsplit("/", 1)[0]:
            pytest.fail("unexpected directory")

    def upload(self, path, stream, *, overwrite):
        if path == MARKER:
            if overwrite is not False or path in self.blobs:
                pytest.fail("marker must be a fresh create")
            self.blobs[path] = stream.read()
            self.marker_ops.append(self.blobs[path])
            if self.on_open:
                self.on_open()
            return
        self.writes.append(path)
        if path != PROFILE or overwrite is not False or path in self.blobs:
            pytest.fail("unexpected write or overwrite")
        self.blobs[path] = stream.read()

    def delete(self, path):
        if path != MARKER or self.blobs.get(path) != self.marker_ops[-1]:
            pytest.fail("Job attempted to delete anything but its own exact marker")
        self.marker_ops.append("deleted")
        del self.blobs[path]

    def do(self, method, path, *, query=None, headers=None):
        if method != "GET":
            pytest.fail("unexpected SDK mutation")
        if path == "/api/2.2/jobs/runs/get":
            assert query == {"run_id": int(RUN), "include_history": True}
            return self.run
        if path == "/api/2.2/jobs/list":
            if query == {"name": "cap-deploy-prod"}:
                return {"jobs": [{"job_id": 78}]}
            if query == {"name": ACCESS}:
                return {"jobs": self.access_listed}
            assert query == {"name": JOB}
            return {"jobs": self.listed}
        if path == "/api/2.2/jobs/get":
            return {77: self.job, 78: self.deployment, 79: self.access, self.runner["job_id"]: self.runner}[query["job_id"]]
        if path == SCIM + "Me":
            return self.me
        if path == SCIM + "Users/57":
            return self.user
        if path == "/api/2.0/account/scim/v2/Users/57":
            return self.account_user
        if path == SCIM + "Groups":
            assert query["filter"] == 'displayName eq "admins"'
            return {"Resources": [self.admins] if query["startIndex"] == 1 else []}
        if path == SCIM + "Groups/222":
            return self.admins
        if path == SCIM + "Groups/911":
            return self.data_group
        if path == SCIM + "Groups/88":
            if self.workspace_group is None:
                raise NotFound(PRIVATE)
            return self.workspace_group
        if path == "/api/2.0/preview/permissionassignments":
            return {"permission_assignments": [self.group_assignment]}
        if path == SCIM + "ServicePrincipals":
            results = [sp for sp in self.principals.values() if query["filter"] == f'applicationId eq "{sp["applicationId"]}"']
            return {"Resources": results if query["startIndex"] == 1 else []}
        if path.startswith(SCIM + "ServicePrincipals/"):
            return self.principals[path.split("/")[-1]]
        if path == GROUPS + "/911":
            return {"id": "911", "displayName": "Original Readers", "members": [{"value": "41"}]}
        if path == GROUPS + "/333":
            return self.approvers
        if path == GROUPS:
            assert query["filter"] == f'displayName eq "{self.model_group["displayName"]}"'
            return {"Resources": [self.model_group]}
        if path == GROUPS + "/88":
            return self.model_group
        if path == "/api/2.0/sql/warehouses/" + WH:
            return self.warehouse
        if path == "/api/2.0/permissions/warehouses/" + WH:
            return {"access_control_list": self.acl}
        if path == UC + "current-metastore-assignment":
            return self.assignment
        if path == UC + "metastore_summary":
            return self.store
        if path == UC + "model-services/" + self.model:
            return {"name": "model-services/" + self.model, "effective_owner": self.model_owner, "metastore_id": STORE}
        for endpoint in ("permissions/", "effective-permissions/"):
            if path.startswith(UC + endpoint):
                resource = path.removeprefix(UC + endpoint)
                if resource == "metastore/" + STORE:
                    assert query["principal"] in {LEFT, RIGHT, "account users", "Original Readers", self.model_group["displayName"]}
                    reads = self.metastore_reads if endpoint == "effective-permissions/" else self.direct_metastore_reads
                    reads.append(query["principal"])
                elif resource == "table/hidden.answers.key" and query == {"principal": OWNER}:
                    assert endpoint == "effective-permissions/"
                elif resource not in {"catalog/kit", "schema/kit.cap_gateway", "model_service/" + self.model}:
                    pytest.fail("unexpected data object lookup")
                if not query:
                    assert resource == "model_service/" + self.model and endpoint == "effective-permissions/"
                    return {"privilege_assignments": [
                        {"principal": name, "privileges": [{"privilege": p} for p in rights]}
                        for (key, name), rights in (self.direct | self.effective).items() if key == resource]}
                key = resource, query["principal"]
                rights = (self.direct if endpoint == "permissions/" else self.effective).get(key, [])
                if endpoint == "effective-permissions/":
                    rights = [{"privilege": p} for p in rights]
                return {"privilege_assignments": [{"principal": key[1], "privileges": rights}] if rights else []}
        pytest.fail("unexpected SDK request")

    def sql(self, text, *, args=None):
        if MARKER in self.blobs:
            pytest.fail("marker remained open during authorization")
        self.queries.append(text)
        if text == "DESCRIBE HISTORY `kit`.cap_obs.app_actions_v1":
            return History(self.commits)
        if "FROM `kit`.cap_obs.app_actions_v1 WHERE action_id = :digest LIMIT 2" in text:
            assert "_metadata.row_commit_version AS version" in text
            return NS(collect=lambda: [a for a in self.actions if a["action_id"] == args["digest"]][:2])
        if "FROM `kit`.cap_evals.study_specs_v1 WHERE study_id = :study" in text:
            assert "ORDER BY revision_num DESC LIMIT 2" in text
            return NS(collect=lambda: [r for r in self.revisions if r["study_id"] == args["study"]][:2])
        pytest.fail("unexpected SQL")

    def register(self):
        return registration.register(self, self.args, self.argv)


@pytest.fixture
def world(monkeypatch, request):
    w = World(getattr(request, "param", "codex"))
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    monkeypatch.setattr(registration, "time", NS(time=lambda: w.now, monotonic=lambda: w.now,
                                              sleep=lambda seconds: setattr(w, "now", w.now + seconds)))
    monkeypatch.setattr(registration.grants, "time", registration.time)
    monkeypatch.setitem(sys.modules, "pyspark.sql", NS(SparkSession=NS(builder=NS(getOrCreate=lambda: w))))
    monkeypatch.setattr(sys, "argv", [SCRIPT, *w.argv])
    monkeypatch.setattr(registration, "WorkspaceClient", lambda **kw: w)
    monkeypatch.setattr(registration, "Config", NS)
    monkeypatch.setattr(controller, "WorkspaceClient", lambda **kw: w)
    monkeypatch.setattr(controller, "Config", NS)
    previous = logging.root.manager.disable
    yield w
    logging.disable(previous)


def refused(w):
    with pytest.raises(policy.ReaderError) as exc:
        w.register()
    assert exc.value.__context__ is None
    assert not w.writes and MARKER not in w.blobs


def protected_profile(world, **options):
    from test_protected_receipts import mark

    world.profile.update(grading=GRADING, **options)
    world.study["claims_matrix_json"] = encode(mark({
        "suite_name": world.profile["suite"], "rows": [{"task_slug": f"case-{i}"} for i in range(7)],
    })).decode()
    # Only the managed reference's metadata and owner are available to registration.
    table = NS(full_name=world.profile["protected"][0], table_id=GRADING["table_id"], owner=OWNER, metastore_id=STORE,
               table_type=NS(value="MANAGED"), data_source_format=NS(value="DELTA"),
               columns=[NS(name=k, type_text=v) for k, v in
                        (("question_id", "string"), ("answer", "string"), ("unit", "string"), ("prec", "int"))])
    world.tables = NS(get=lambda full_name: {table.full_name: table}[full_name])
    world.catalogs = world.schemas = NS(get=lambda name: NS(owner=OWNER))
    world.approve()
    return table


@pytest.mark.parametrize("world", ["codex", "claude-code"], indirect=True)
def test_only_the_reviewed_existing_pair_is_registered(world, monkeypatch, capsys):
    w = world
    if w.leaf == "coding_default":
        w.study["status"] = "card_locked"
        w.managing["python_wheel_task"]["parameters"] = [SCRIPT, *w.argv]
    monkeypatch.setattr(controller.Controller, "process", lambda _: pytest.fail("lifecycle dispatch"))
    before = dict(w.blobs)
    assert registration.main() is None
    assert w.marker_ops == ["directory", receipt(), "deleted"]
    assert w.writes == [PROFILE.rsplit("/", 1)[0], PROFILE]
    assert w.blobs == {**before, PACKET: w.pending, PROFILE: encode(w.profile)}
    pair = sha(encode(w.profile))
    assert pair != w.audit["params_sha256"]
    sealed = policy.Request("kit", "prod", "37", "example", 6, "a" * 64, pair)
    assert sealed.profile(w) == w.profile
    assert capsys.readouterr() == ("", "")
    assert all(not any(name in s for name in ("hidden.", "original.", "modeled.", "harbor_trials")) for s in w.queries)


def test_file_arrival_still_routes_only_to_lifecycle(world, monkeypatch):
    w = world
    monkeypatch.setattr(sys, "argv", [CONTROLLER, *w.argv])
    w.run.update(job_id=79, trigger="FILE_ARRIVAL")
    monkeypatch.setattr(registration, "register", lambda *_: pytest.fail("registration on event"))
    calls = []
    monkeypatch.setattr(controller.Controller, "process", lambda proc: calls.append(proc.args.run))
    controller.main()
    assert calls == [RUN] and not w.reads and not w.writes and not w.queries


def test_lifecycle_controller_rejects_a_manual_run_without_waiting(world, monkeypatch):
    monkeypatch.setattr(sys, "argv", [CONTROLLER, *world.argv])
    world.run.update(job_id=79)
    monkeypatch.setattr(controller.Controller, "process", lambda _: pytest.fail("manual lifecycle dispatch"))
    with pytest.raises(RuntimeError):
        controller.main()
    assert world.now == NOW and not world.reads and not world.writes and not world.queries


def test_registration_entry_through_kit_wheel_launcher(world, monkeypatch, capsys):
    # Exercise runpy with the same arguments as the deployed wheel, using
    # the source tree in place of an unpacked archive before publication.
    monkeypatch.setattr(cap_kit_evals, "unpack", lambda: REPO)
    monkeypatch.setattr(sys, "path", sys.path.copy())
    monkeypatch.setattr(sys, "argv", ["run", SCRIPT, *world.argv])
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda **kw: world)
    monkeypatch.setattr(databricks.sdk.core, "Config", NS)
    # The script imports time in its own module namespace under runpy.
    monkeypatch.setattr(time, "time", lambda: world.now)
    assert cap_kit_evals.run() is None
    assert world.blobs[PROFILE] == encode(world.profile)
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("creator", [CI, OWNER])
@pytest.mark.parametrize("audit", ["missing", "nonhuman", "valid"])
def test_run_as_or_exact_operator_may_appear_as_creator_but_neither_replaces_the_audit(world, creator, audit):
    world.run["creator_user_name"] = creator
    world.job["creator_user_name"] = "job-owner@example.invalid"
    if audit == "missing":
        world.actions.clear()
    if audit == "nonhuman":
        world.commit["userName"] = CI
    if audit == "valid":
        world.register()
        assert world.blobs[PROFILE] == encode(world.profile)
    else:
        refused(world)


@pytest.mark.parametrize("creator", ["other@example.invalid", OWNER.lower(), OWNER + " ", EVAL, TRIAL])
def test_unrelated_creator_is_refused_despite_valid_delta_author_and_matching_job_owner(world, creator):
    world.job["creator_user_name"] = OWNER
    world.run["creator_user_name"] = creator
    refused(world)


def test_registration_does_not_occupy_the_lifecycle_slot_while_waiting(world, monkeypatch):
    # Run the real file-arrival verifier while the manual Job is still
    # between reads. It must use the separate Job and never touch the packet.
    world.on_open = None
    calls = []
    monkeypatch.setattr(controller.Controller, "process", lambda proc: calls.append(proc.args.run))

    def process_event(seconds):
        world.now += seconds
        event = {**world.run, "trigger": "FILE_ARRIVAL", "run_id": 91, "job_id": 79}
        with monkeypatch.context() as event_context:
            event_context.setattr(sys, "argv", [CONTROLLER, "--run", "91", *world.argv[2:]])
            event_context.setattr(world.jobs, "get_run", lambda run_id, include_history: jobs.Run.from_dict(event))
            controller.main()
        assert calls == ["91"] and world.blobs[MARKER] == receipt()
        world.commit["committed_ms"] = world.now * 1000
        world.deliver()

    monkeypatch.setattr(registration.time, "sleep", process_event)
    registration.main()
    assert calls == ["91"] and world.blobs[PROFILE] == encode(world.profile)


def test_checked_in_registration_is_independent_of_both_file_triggers(world):
    source = (REPO / "bundles/evals/resources/reader_access.yml").read_text()
    variables = {"var.ci_application_id": CI, "var.eval_application_id": EVAL, "var.trial_application_id": TRIAL,
                 "var.kit_folder": world.args.kit_folder, "var.catalog": "kit", "var.environment": "prod",
                 "var.eval_warehouse_id": WH, "var.reader_access_pause_status": "UNPAUSED",
                 "resources.jobs.cap_harbor_codex.id": '"81"', "resources.jobs.cap_harbor_regression.id": '"82"'}
    for key, value in variables.items():
        source = source.replace("${" + key + "}", value)
    resources = yaml.safe_load(source)["resources"]["jobs"]
    manual = resources["cap_studio_reader_register"]
    lifecycle = resources["cap_studio_reader_access"]
    watch = resources["cap_studio_reader_watch"]
    assert not {"trigger", "triggers", "schedule", "continuous", "permissions", "parameters"} & manual.keys()
    assert manual["run_as"] == lifecycle["run_as"] == {"service_principal_name": CI}
    assert manual["max_concurrent_runs"] == 1 and manual["queue"] == {"enabled": False}
    task, = manual["tasks"]
    assert task["max_retries"] == 0 and task["retry_on_timeout"] is False
    assert task["python_wheel_task"]["parameters"] == [SCRIPT, *lifecycle["tasks"][0]["python_wheel_task"]["parameters"][1:]]
    assert lifecycle["trigger"]["file_arrival"]["url"] == policy.inbox("kit") + "/"
    assert watch["trigger"]["file_arrival"]["url"] == policy.watch_folder("kit") + "/"
    for resource in (lifecycle, watch):
        assert "triggers" not in resource and len(resource["tasks"]) == 1
    for resource in (manual, lifecycle):
        dependencies = resource["environments"][0]["spec"]["dependencies"]
        assert dependencies == ["databricks-sdk==0.168.0", "PyYAML==6.0.3", "../dist/cap_kit_evals-*.whl"]
        dependencies[-1] = WHEEL
    world.job["settings"] = manual
    world.access["settings"] = lifecycle
    world.register()
    assert world.blobs[PROFILE] == encode(world.profile)


@pytest.mark.parametrize("admin", [True, False])
def test_ordinary_group_can_supply_sql_access_but_not_an_admin_role(world, admin):
    reader = world.principals["41"]
    reader["entitlements"].pop()
    reader["groups"] = [{"display": "Original Readers", "value": "911"}]
    world.acl.append({"group_name": "Original Readers", "all_permissions": [{"permission_level": "CAN_USE"}]})
    world.effective[("model_service/" + world.model, LEFT)] = ["READ_METADATA"]
    if admin:
        world.data_group["roles"] = [{"value": "account_admin"}]
        refused(world)
    else:
        world.register()
        assert world.blobs[PROFILE] == encode(world.profile)


@pytest.mark.parametrize("principal,side", [("Original Readers", "current"), ("account users", None)])
@pytest.mark.parametrize("privilege", ["EXECUTE", "MANAGE", "ALL_PRIVILEGES"])
def test_registration_checks_other_group_grants_even_if_the_reader_filter_is_empty(world, principal, side, privilege):
    world.principals["41"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    world.effective[("model_service/" + world.model, principal)] = [privilege]
    with pytest.raises(policy.ReaderError, match="execution") as exc:
        world.register()
    assert exc.value.side == side and exc.value.__context__ is None and not world.writes


@pytest.mark.parametrize("owner", [None, "account users", "Account Users", "independent"])
def test_metastore_grants_are_checked_for_both_readers_regardless_of_owner(world, owner):
    world.store["owner"] = owner
    if owner and owner.lower() == "account users":
        protected_profile(world, restricted_sandbox=True, controlled_query=True)
    world.direct[("metastore/" + STORE, RIGHT)] = ["USE_MARKETPLACE_ASSETS"]
    world.effective[("metastore/" + STORE, RIGHT)] = ["USE_MARKETPLACE_ASSETS"]
    world.register()
    principals = {LEFT, RIGHT, "account users", world.model_group["displayName"]}
    assert set(world.metastore_reads) == set(world.direct_metastore_reads) == principals
    assert world.blobs[PROFILE] == encode(world.profile)


@pytest.mark.parametrize("app", [LEFT, RIGHT])
@pytest.mark.parametrize("owner", [None, "account users", "independent"])
@pytest.mark.parametrize("privilege", ["CREATE_CATALOG", "MANAGE", "ALL_PRIVILEGES", "UNKNOWN_PRIVILEGE"])
def test_metastore_rights_never_follow_from_an_owner_exception(world, app, owner, privilege):
    world.store["owner"] = owner
    if owner == "account users":
        protected_profile(world, restricted_sandbox=True)
    world.effective[("metastore/" + STORE, app)] = ["USE_MARKETPLACE_ASSETS", privilege]
    refused(world)
    assert app in world.metastore_reads and app in world.direct_metastore_reads


@pytest.mark.parametrize("app", [LEFT, RIGHT])
@pytest.mark.parametrize("privilege", ["CREATE_CATALOG", "MANAGE", "ALL_PRIVILEGES", "UNKNOWN_PRIVILEGE"])
def test_restricted_registration_rejects_direct_rights_even_if_effective_view_omits_them(world, app, privilege):
    world.store["owner"] = "account users"
    protected_profile(world, restricted_sandbox=True)
    world.direct[("metastore/" + STORE, app)] = [privilege]
    world.effective[("metastore/" + STORE, app)] = ["USE_MARKETPLACE_ASSETS"]
    with pytest.raises(policy.ReaderError, match="isolation"):
        world.register()
    assert app in world.metastore_reads and app in world.direct_metastore_reads and not world.writes


@pytest.mark.parametrize("principal", ["Original Readers", "account users", "cap-study-model-123-prod-coding_astra"])
@pytest.mark.parametrize("source", ["direct", "effective"])
def test_registration_checks_group_metastore_grants_outside_reader_filters(world, principal, source):
    world.store["owner"] = "account users"
    protected_profile(world, restricted_sandbox=True)
    world.principals["41"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    getattr(world, source)[("metastore/" + STORE, principal)] = ["MANAGE"]
    with pytest.raises(policy.ReaderError, match="isolation"):
        world.register()
    assert principal in world.metastore_reads and principal in world.direct_metastore_reads and not world.writes


@pytest.mark.parametrize("owner", ["account users", "Account Users"])
@pytest.mark.parametrize("options", [None, {}, {"allow_synthetic_names": True}], ids=["v1", "v2", "v3"])
def test_broad_metastore_owner_blocks_all_legacy_registrations(world, owner, options):
    world.store["owner"] = owner
    if options is not None:
        protected_profile(world, **options)
    with pytest.raises(policy.ReaderError, match="metastore"):
        world.register()
    assert not world.writes and not world.metastore_reads and not world.direct_metastore_reads


def test_broad_codex_needs_an_explicit_new_decision_and_cannot_replace_an_existing_pair(world):
    world.store["owner"] = "Account Users"
    protected_profile(world, restricted_sandbox=True)
    original = encode(world.profile)
    with pytest.raises(policy.ReaderError, match="metastore"):
        world.register()
    assert not world.writes and PROFILE not in world.blobs and encode(world.profile) == original
    # The same study may already have an immutable strict enrollment.
    world.blobs.pop(PACKET)
    world.blobs[PROFILE] = original
    world.register()
    assert not world.writes and world.blobs[PROFILE] == original
    world.blobs.pop(PACKET)
    protected_profile(world, restricted_sandbox=True, controlled_query=True)
    refused(world)
    assert world.blobs[PROFILE] == original


@pytest.mark.parametrize("world", ["codex", "claude-code"], indirect=True)
def test_controlled_requires_codex_and_compatible_draft_settings(world):
    protected_profile(world, restricted_sandbox=True, controlled_query=True)
    if world.leaf == "coding_astra":
        world.study["arms_plan_json"] = '{"job_key":"cap_harbor_codex","reasoning_effort":"medium"}'
    refused(world)


@pytest.mark.parametrize("admin", [False, True])
def test_restricted_sandbox_is_not_authority_to_delegate_a_managed_reference(world, admin):
    world.store["owner"] = "Account Users"
    protected_profile(world, restricted_sandbox=True, controlled_query=True).owner = "different"
    if admin:
        world.account_user["roles"] = [{"value": "account_admin"}]
        world.register()
        assert world.blobs[PROFILE] == encode(world.profile)
    else:
        with pytest.raises(policy.ReaderError, match="grader"):
            world.register()
        assert not world.writes


@pytest.mark.parametrize("owner", [LEFT, "42", "Modeled", "Original Readers", "users", "cap-study-model-123-prod-coding_astra"])
def test_restricted_sandbox_cannot_excuse_a_named_reader_or_group_owner(world, owner):
    world.principals["41"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    world.store["owner"] = owner
    protected_profile(world, restricted_sandbox=True)
    with pytest.raises(policy.ReaderError, match="isolation"):
        world.register()
    assert not world.writes


def test_managed_reference_must_belong_to_bound_metastore(world):
    protected_profile(world, restricted_sandbox=True).metastore_id = LEFT
    with pytest.raises(policy.ReaderError, match="grader"):
        world.register()
    assert not world.writes


@pytest.mark.parametrize("owner", [LEFT, RIGHT, "41", "42", "Original", "modeled", "users", "Original Readers", " "])
def test_a_reader_or_its_group_cannot_own_the_metastore(world, owner):
    world.principals["41"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    world.store["owner"] = owner
    with pytest.raises(policy.ReaderError, match="isolation"):
        world.register()
    assert not world.writes


@pytest.mark.parametrize("change", [
    lambda w: w.assignment.update(workspace_id=234),
    lambda w: w.assignment.update(metastore_id=str(UUID(int=222))),
    lambda w: w.store.update(metastore_id=None),
    lambda w: w.store.update(metastore_id="invalid"),
    lambda w: (w.assignment.update(metastore_id=LEFT), w.store.update(metastore_id=LEFT)),
])
def test_workspace_assignment_metastore_and_service_must_agree(world, change):
    change(world)
    refused(world)


@pytest.mark.parametrize("change", [
    lambda w: setattr(w.config, "auth_type", "oauth-m2m"),
    lambda w: w.run.update(run_type="SUBMIT_RUN"),
    lambda w: w.run.update(job_run_id=9),
    lambda w: w.run.update(job_id=80),
    lambda w: w.run.update(trigger="FILE_ARRIVAL"),
    lambda w: w.run.update(trigger="RUN_JOB_TASK"),
    lambda w: w.run.update(trigger="RETRY"),
    lambda w: w.run.update(trigger_info={"run_id": 17}),
    lambda w: w.run.update(state={"life_cycle_state": "TERMINATING"}),
    lambda w: w.run.update(attempt_number=1),
    lambda w: w.run.update(original_attempt_run_id=23),
    lambda w: w.run.update(repair_history=[{"type": "ORIGINAL"}, {"type": "REPAIR"}]),
    lambda w: w.run.update(repair_history=[{"type": "REPAIR"}]),
    lambda w: w.run.update(repair_history=[{"type": "ORIGINAL", "task_run_ids": [777]}]),
    lambda w: w.run.update(job_parameters=[{"name": "mode", "value": "register"}]),
    lambda w: w.run.update(overriding_parameters={"python_params": w.argv}),
    lambda w: w.run.update(next_page_token="unverified"),
    lambda w: w.run["tasks"].append(w.managing),
    lambda w: w.managing.update(attempt_number=1),
    lambda w: w.managing.pop("attempt_number"),
    lambda w: w.managing.update(status={"state": "TERMINATED"}),
    lambda w: w.managing.update(state={"life_cycle_state": "SKIPPED"}),
    lambda w: w.managing.update(task_key="other"),
    lambda w: w.managing["python_wheel_task"].update(package_name="other"),
    lambda w: w.managing.update(resolved_values={"python_wheel_task": {"parameters": [SCRIPT, "--run", "5"]}}),
    lambda w: w.listed.append({"job_id": 87}),
    lambda w: w.job.update(has_more=True),
    lambda w: w.job.update(run_as_user_name=EVAL),
    lambda w: w.job["settings"].update(run_as={"user_name": OWNER}),
    lambda w: w.job["settings"].update(name="different"),
    lambda w: w.job["settings"].update(max_concurrent_runs=2),
    lambda w: w.job["settings"].update(parameters=[{"name": "other"}]),
    lambda w: w.job["settings"]["tasks"].append(w.configured),
    lambda w: w.job["settings"].update(trigger=w.access["settings"]["trigger"]),
    lambda w: w.job["settings"].update(triggers=[{"pause_status": "PAUSED"}]),
    lambda w: w.job["settings"].update(schedule={"quartz_cron_expression": "0 0 * * * ?", "timezone_id": "UTC"}),
    lambda w: w.job["settings"].update(continuous={"pause_status": "UNPAUSED"}),
    lambda w: w.configured.update(max_retries=1),
    lambda w: w.configured.update(retry_on_timeout=True),
    lambda w: w.configured.update(disable_auto_optimization=False),
    lambda w: w.configured.update(environment_key="controller"),
    lambda w: w.managing.update(max_retries=1),
    lambda w: w.managing.update(retry_on_timeout=True),
    lambda w: w.managing.update(task_key="manage"),
    lambda w: w.run.update(creator_user_name=None),
    lambda w: w.run.update(job_id=79),
    lambda w: w.listed.clear(),
    lambda w: w.access_listed.clear(),
    lambda w: w.access_listed.append({"job_id": 76}),
    lambda w: w.access.update(run_as_user_name=EVAL),
    lambda w: w.access["settings"].update(name=JOB),
    lambda w: w.access["settings"].update(parameters=[{"name": "mode"}]),
    lambda w: w.access["settings"]["trigger"].update(pause_status="PAUSED"),
    lambda w: w.access["settings"]["trigger"]["file_arrival"].update(url="untrusted"),
    lambda w: w.lifecycle_task["python_wheel_task"]["parameters"].__setitem__(0, SCRIPT),
    lambda w: w.lifecycle_task["python_wheel_task"]["parameters"].__setitem__(-1, "99"),
    lambda w: w.access["settings"]["environments"][0]["spec"]["dependencies"].__setitem__(-1, WHEEL.replace("abc", "abb")),
    lambda w: w.job["settings"]["environments"][0]["spec"]["dependencies"].append("extra"),
    lambda w: w.configured.update(task_key="other"),
    lambda w: w.configured["python_wheel_task"].update(entry_point="other"),
    lambda w: w.configured["python_wheel_task"].update(named_parameters={"run": RUN}),
    lambda w: w.configured["python_wheel_task"]["parameters"].extend(["--env", "prod"]),
    lambda w: w.configured["python_wheel_task"]["parameters"].__setitem__(2, RUN),
    lambda w: w.configured["python_wheel_task"]["parameters"].__setitem__(0, "other.py"),
    lambda w: w.me.update(userName=OWNER),
    lambda w: setattr(w.args, "trial_id", EVAL),
    lambda w: setattr(w.args, "codex", w.args.claude),
    lambda w: setattr(w.args, "env", "qa"),
    lambda w: w.argv.extend(["--catalog", "kit"]),
])
def test_only_an_original_dedicated_registration_task_may_read_the_packet(world, change):
    change(world)
    refused(world)
    assert not world.reads and not world.queries and not world.marker_ops


@pytest.mark.parametrize("change", [
    lambda w: w.install(killed=True),
    lambda w: w.install(enabled=False),
    lambda w: w.record.update(status="started"),
    lambda w: w.pins["service_principals"]["cap-eval"].update(application_id=LEFT),
    lambda w: w.direct.clear(),
    lambda w: w.direct.pop(("model_service/" + w.model, EVAL)),
    lambda w: w.direct.update({("model_service/" + w.model, LEFT): ["EXECUTE"]}),
    lambda w: w.effective.update({("model_service/" + w.model, RIGHT): ["EXECUTE"]}),
    lambda w: w.effective.update({("catalog/kit", LEFT): ["ALL_PRIVILEGES"]}),
    lambda w: setattr(w, "model_owner", LEFT),
    lambda w: setattr(w, "model_owner", w.model_group["displayName"]),
    lambda w: w.effective.update({("model_service/" + w.model, w.model_group["displayName"]): ["MANAGE"]}),
    lambda w: w.model_group.update(members=[{"value": "42"}]),
    lambda w: w.model_group.update(members=[{"value": "93"}]),
    lambda w: w.model_group.update(roles=[{"value": "admin"}]),
    lambda w: setattr(w, "workspace_group", None),
    lambda w: w.group_assignment.update(permissions=["ADMIN"]),
    lambda w: w.group_assignment["principal"].update(principal_id=89),
    lambda w: w.workspace_group.update(id="89"),
    lambda w: w.workspace_group.update(displayName="different"),
    lambda w: w.workspace_group.update(meta={"resourceType": "WorkspaceGroup"}),
    lambda w: w.workspace_group.update(members=[{"value": "41"}]),
    lambda w: w.workspace_group.update(groups=[{"value": "222"}]),
    lambda w: w.workspace_group.update(entitlements=[{"value": "allow-cluster-create"}]),
    lambda w: w.acl.pop(),
    lambda w: w.acl[-1].update(group_name="unrelated"),
    lambda w: w.acl[-1]["all_permissions"][0].update(inherited=True),
    lambda w: w.acl[-1]["all_permissions"][0].update(permission_level="CAN_MANAGE"),
    lambda w: w.warehouse.update(name="different"),
    lambda w: w.acl.append({"service_principal_name": LEFT, "all_permissions": [{"permission_level": "CAN_MANAGE"}]}),
    lambda w: w.principals.pop("42"),
    lambda w: w.principals.update({"43": {**w.principals["41"], "id": "43"}}),
    lambda w: w.principals["41"].update(id="57"),
    lambda w: w.principals["42"].update(id="41"),
    lambda w: w.principals["41"].update(active=False),
    lambda w: w.principals["41"].update(displayName="Reassigned"),
    lambda w: w.principals["41"].update(roles=[{"value": "account_admin"}]),
    lambda w: w.principals["42"].update(groups=[{"display": "Admins"}]),
    lambda w: w.principals["41"].update(groups=[{"display": "cap-admins", "value": "18"}]),
    lambda w: w.principals["41"]["entitlements"].append({"value": "allow-cluster-create"}),
    lambda w: w.principals["41"]["entitlements"].pop(),
    lambda w: w.admins["members"].append({"value": "42", "$ref": "ServicePrincipals/42"}),
])
def test_no_privileged_readers_disabled_models_or_changed_deployment(world, change):
    change(world)
    refused(world)


@pytest.mark.parametrize("app", [CI, EVAL, TRIAL, PROBE])
def test_renaming_a_runtime_principal_cannot_make_it_a_reader(world, app):
    world.principals["41"]["applicationId"] = world.profile["readers"][0]["application_id"] = app
    world.approve()
    refused(world)


@pytest.mark.parametrize("change", [
    lambda w: w.managing.update(run_id=777),
    lambda w: w.run.update(status={"state": "TERMINATING"}),
    lambda w: w.run.update(trigger="FILE_ARRIVAL"),
    lambda w: w.run["repair_history"].append({"type": "REPAIR"}),
    lambda w: w.user.update(active=False),
    lambda w: w.actions.clear(),
    lambda w: w.study.update(revision_num=5),
    lambda w: w.blobs.update({PACKET: w.blobs[PACKET] + b" "}),
    lambda w: setattr(w, "now", NOW + 600),
])
def test_changed_authority_or_inputs_during_checks_cannot_commit(world, change):
    def changed(*args, **kwargs):
        change(world)
        return world.install_record(*args, **kwargs)

    world.workspace.download = changed
    refused(world)


@pytest.mark.parametrize("change", [
    lambda w: w.access["settings"]["trigger"].update(pause_status="PAUSED"),
    lambda w: w.access.update(run_as_user_name=TRIAL),
    lambda w: w.job["settings"].update(name=ACCESS),
    lambda w: w.configured["python_wheel_task"]["parameters"].__setitem__(0, CONTROLLER),
    lambda w: w.run.update(creator_user_name="different@example.invalid"),
    lambda w: w.run.update(creator_user_name=OWNER),
    lambda w: w.effective.update({("metastore/" + STORE, LEFT): ["CREATE_CATALOG"]}),
    lambda w: w.direct.update({("metastore/" + STORE, "account users"): ["MANAGE"]}),
    lambda w: w.store.update(owner="changed-independent"),
])
def test_registration_rechecks_both_launchers_and_metastore_rights_before_writing(world, change):
    original = world.download

    def after_validation(path):
        if path == PROFILE:
            change(world)
        return original(path)

    world.download = after_validation
    refused(world)


@pytest.mark.parametrize("change", [
    lambda w: w.run.update(status={"state": "TERMINATING"}),
    lambda w: w.managing.update(attempt_number=1),
    lambda w: w.access["settings"]["trigger"].update(pause_status="PAUSED"),
    lambda w: w.configured.update(max_retries=1),
    lambda w: setattr(w, "now", NOW + 600),
    lambda w: w.blobs.update({PACKET: w.blobs[PACKET] + b"\n"}),
    lambda w: w.study.update(claims_matrix_json='{"suite_name":"envs/prod/suites/changed.yaml"}'),
    lambda w: w.study.update(revision_num=12),
    lambda w: w.study.update(owner_user="other@example.invalid"),
    lambda w: w.user.update(active=False),
    lambda w: w.approvers.update(members=[]),
    lambda w: w.store.update(owner="changed-independent"),
])
def test_no_upload_after_cancellation_retry_or_expiry_while_creating_parent(world, change):
    mkdir = world.create_directory
    world.create_directory = lambda directory: mkdir(directory) if directory == OPEN_DIR else change(world)
    refused(world)
    assert world.marker_ops == ["directory", receipt(), "deleted"]
    assert PROFILE not in world.blobs


@pytest.mark.parametrize("read", [2, 3])
@pytest.mark.parametrize("owner", [OWNER, None])
def test_removing_broad_ownership_invalidates_registration_without_a_broad_owner_warning(world, read, owner):
    world.store["owner"] = "account users"
    protected_profile(world, restricted_sandbox=True, controlled_query=True)
    summary = world.metastores.summary
    calls = 0

    def changed():
        nonlocal calls
        calls += 1
        if calls == read:
            world.store["owner"] = owner
        return summary()

    world.metastores.summary = changed
    with pytest.raises(policy.ReaderError, match="isolation"):
        world.register()
    assert PROFILE not in world.blobs


@pytest.mark.parametrize("stage", ["_operator", "_study"])
def test_cancellation_during_final_authority_check_never_writes_profile(world, monkeypatch, stage):
    original = getattr(registration, stage)

    def cancelled(*args, **kwargs):
        value = original(*args, **kwargs)
        if world.writes:
            world.run["status"] = {"state": "TERMINATING"}
        return value

    monkeypatch.setattr(registration, stage, cancelled)
    with pytest.raises(policy.ReaderError):
        world.register()
    assert world.writes == [PROFILE.rsplit("/", 1)[0]]
    assert PROFILE not in world.blobs


def test_edit_while_profile_is_created_is_detected_without_overwrite_or_cleanup(world):
    upload = world.upload

    def edited(path, stream, *, overwrite):
        upload(path, stream, overwrite=overwrite)
        if path == PROFILE:
            world.study["revision_num"] += 1

    world.upload = edited
    with pytest.raises(policy.ReaderError):
        world.register()
    assert world.blobs[PROFILE] == encode(world.profile)
    assert world.writes == [PROFILE.rsplit("/", 1)[0], PROFILE]


@pytest.mark.parametrize("suffix", [b"", b"\n"])
def test_already_present_exact_bytes_reconcile_without_a_write(world, suffix):
    world.blobs[PROFILE] = encode(world.profile) + suffix
    if suffix:
        refused(world)
    else:
        world.register()
    assert not world.writes
    assert world.marker_ops == ["directory", receipt(), "deleted"]


@pytest.mark.parametrize("race", ["different", "same", "missing"])
def test_an_ambiguous_create_never_overwrites_or_retries(world, race):
    upload = world.upload

    def lost_reply(path, stream, *, overwrite):
        if path == MARKER:
            return upload(path, stream, overwrite=overwrite)
        world.writes.append(path)
        if overwrite is not False or path != PROFILE:
            pytest.fail("unexpected write")
        if race != "missing":
            world.blobs[path] = stream.read() if race == "same" else b"different"
        raise RuntimeError(PRIVATE)

    world.upload = lost_reply
    if race == "same":
        world.register()
    else:
        with pytest.raises(policy.ReaderError):
            world.register()
    if race == "different":
        assert world.blobs[PROFILE] == b"different"
    assert world.writes == [PROFILE.rsplit("/", 1)[0], PROFILE]


def test_failures_do_not_echo_metadata_or_fall_back_to_lifecycle(world, monkeypatch, capsys):
    download = world.download

    def broken(path):
        if path != PACKET or MARKER not in world.blobs:
            return download(path)
        print(path)
        print(world.blobs[path], file=sys.stderr)
        logging.error(PRIVATE)
        raise RuntimeError(PRIVATE)

    world.download = broken
    monkeypatch.setattr(controller.Controller, "process", lambda _: pytest.fail("lifecycle dispatch"))
    with pytest.raises(RuntimeError) as exc:
        registration.main()
    assert exc.value.__context__ is None
    assert str(exc.value) == "READER_REGISTRATION_UNAVAILABLE: access"
    text = "".join(traceback.format_exception(exc.value))
    assert all(x not in text for x in (PRIVATE, LEFT, OWNER, RUN, "hidden.answers.key"))
    assert capsys.readouterr() == ("", "")
    assert not world.writes and world.marker_ops == ["directory", receipt(), "deleted"]


@pytest.mark.parametrize(("category", "change"), [
    ("job", lambda w: w.run.update(job_id=79)),
    ("job", lambda w: w.lifecycle_task.update(task_key="register")),
    ("timeout", lambda w: setattr(w, "on_open", None)),
    ("approval", lambda w: w.commit.update(userName=PRIVATE)),
    ("reader", lambda w: w.principals["42"].update(active=False)),
    ("isolation", lambda w: w.effective.update({("metastore/" + STORE, RIGHT): ["MANAGE"]})),
    ("model", lambda w: w.install(killed=True)),
    ("warehouse", lambda w: w.warehouse.update(name=PRIVATE)),
])
def test_registration_exposes_only_fixed_diagnostics(world, change, category, capsys):
    change(world)
    with pytest.raises(RuntimeError) as exc:
        registration.main()
    assert str(exc.value) == "READER_REGISTRATION_UNAVAILABLE: " + category
    assert exc.value.__context__ is None and capsys.readouterr() == ("", "")
    assert not world.writes


def test_no_decision_closes_marker_at_the_deadline_without_consulting_delta(world):
    world.on_open = None
    refused(world)
    assert world.now == NOW + 150 and set(world.reads) == {PACKET, MARKER}
    assert world.marker_ops == ["directory", receipt(), "deleted"]
    assert not world.queries and PACKET not in world.blobs


@pytest.mark.parametrize("late", [False, True])
def test_preexisting_packet_is_never_claimed_or_removed_even_during_directory_creation(world, late):
    if late:
        mkdir = world.create_directory

        def raced(directory):
            mkdir(directory)
            world.blobs[PACKET] = world.pending

        world.create_directory = raced
    else:
        world.blobs[PACKET] = world.pending
    refused(world)
    assert world.marker_ops == (["directory"] if late else [])
    assert world.blobs[PACKET] == world.pending and not world.queries


@pytest.mark.parametrize("change", [
    lambda w: w.run.update(status={"state": "TERMINATING"}),
    lambda w: w.managing.update(attempt_number=1),
    lambda w: w.access["settings"]["trigger"].update(pause_status="PAUSED"),
    lambda w: setattr(w, "get_workspace_id", lambda: 321),
])
def test_no_marker_after_binding_changes_while_creating_open_directory(world, change):
    mkdir = world.create_directory

    def raced(directory):
        mkdir(directory)
        change(world)

    world.create_directory = raced
    refused(world)
    assert world.marker_ops == ["directory"] and not world.queries and PACKET not in world.blobs


@pytest.mark.parametrize("prior", [receipt(), receipt(NOW - 151), b"unrelated"])
def test_existing_marker_even_if_expired_or_identical_is_never_reused_or_removed(world, prior):
    world.blobs[MARKER] = prior
    with pytest.raises(policy.ReaderError):
        world.register()
    assert world.blobs[MARKER] == prior and not world.marker_ops
    assert not world.writes and not world.queries


@pytest.mark.parametrize("reason", [ResourceAlreadyExists, FileExistsError, PermissionDenied])
def test_competing_create_of_identical_marker_remains_owned_by_its_writer(world, reason):
    def conflict(path, stream, *, overwrite):
        assert path == MARKER and overwrite is False
        world.blobs[path] = stream.read()
        raise reason(PRIVATE)

    world.upload = conflict
    with pytest.raises(policy.ReaderError, match="handoff"):
        world.register()
    assert world.blobs[MARKER] == receipt() and world.marker_ops == ["directory"]
    assert not world.writes and not world.queries


def test_lost_marker_create_response_cleans_only_exact_bytes_and_never_authorizes(world):
    upload = world.upload

    def lost(path, stream, *, overwrite):
        upload(path, stream, overwrite=overwrite)
        raise TimeoutError(PRIVATE)

    world.upload = lost
    refused(world)
    assert world.marker_ops == ["directory", receipt(), "deleted"]
    assert world.blobs[PACKET] == world.pending and not world.queries


def test_lost_marker_create_response_does_not_remove_a_replacement(world):
    def lost(path, stream, *, overwrite):
        assert path == MARKER and overwrite is False
        world.blobs[path] = stream.read() + b"\n"
        raise TimeoutError(PRIVATE)

    world.upload = lost
    with pytest.raises(policy.ReaderError, match="cleanup"):
        world.register()
    assert world.blobs[MARKER] == receipt() + b"\n" and not world.writes and not world.queries


@pytest.mark.parametrize("replacement", [b"different", receipt() + b"\n", receipt(NOW - 1), b"x" * 1025])
def test_replaced_marker_during_delivery_stops_without_deleting_another_writers_bytes(world, replacement):
    download = world.download

    def race(path):
        result = download(path)
        if path == PACKET and MARKER in world.blobs:
            world.blobs[MARKER] = replacement
        return result

    world.download = race
    with pytest.raises(policy.ReaderError, match="cleanup"):
        world.register()
    assert world.blobs[MARKER] == replacement and world.blobs[PACKET] == world.pending
    assert not world.writes and not world.queries


@pytest.mark.parametrize("deleted", [False, True])
def test_marker_delete_requires_verified_absence_and_never_reissues_on_a_lost_reply(world, deleted):
    remove = world.delete
    attempts = []

    def lost(path):
        attempts.append(path)
        if deleted:
            remove(path)
        raise TimeoutError(PRIVATE)

    world.delete = lost
    if deleted:
        world.register()
        assert MARKER not in world.blobs and world.blobs[PROFILE] == encode(world.profile)
    else:
        with pytest.raises(policy.ReaderError, match="cleanup"):
            world.register()
        assert world.blobs[MARKER] == receipt() and not world.writes and not world.queries
    assert attempts == [MARKER] and world.blobs[PACKET] == world.pending


@pytest.mark.parametrize("change", [
    lambda w: w.run.update(status={"state": "TERMINATING"}),
    lambda w: w.run.update(repair_history=[{"type": "REPAIR"}]),
    lambda w: w.access["settings"]["trigger"].update(pause_status="PAUSED"),
    lambda w: w.job.update(run_as_user_name=TRIAL),
    lambda w: w.managing.update(run_id=444),
    lambda w: setattr(w, "get_workspace_id", lambda: 321),
])
def test_live_job_and_both_launchers_are_rechecked_on_delivery_before_delta(world, change):
    def arrive():
        world.deliver()
        change(world)

    world.on_open = arrive
    refused(world)
    assert world.marker_ops == ["directory", receipt(), "deleted"] and not world.queries
    assert world.blobs[PACKET] == world.pending


@pytest.mark.parametrize("offset_ms", [-1, 0])
def test_delta_commit_cannot_predate_actual_marker_open_even_within_the_same_second(world, offset_ms):
    world.now = NOW + 0.5
    world.commit["committed_ms"] = NOW * 1000 + 500 + offset_ms
    world.audit["clicked_at"] = NOW + 1
    if offset_ms < 0:
        refused(world)
        assert any(query.startswith("DESCRIBE HISTORY") for query in world.queries)
    else:
        world.register()
        assert world.blobs[PROFILE] == encode(world.profile)
    assert world.marker_ops == ["directory", receipt(), "deleted"]


def test_a_later_commit_cannot_authorize_an_already_delivered_packet(world):
    remove = world.delete

    def close(path):
        remove(path)
        world.now += 2
        world.commit["committed_ms"] = (NOW + 1) * 1000

    world.delete = close
    refused(world)
    assert any(query.startswith("DESCRIBE HISTORY") for query in world.queries)


@pytest.mark.parametrize("wall,elapsed", [(150, 3), (3, 150), (-1, 3), (151, 151)])
def test_wall_or_monotonic_expiry_and_clock_rollback_close_the_window(world, monkeypatch, wall, elapsed):
    world.on_open = None
    monotonic = 0

    def advance(seconds):
        nonlocal monotonic
        monotonic += elapsed
        world.now += wall
        world.deliver()

    monkeypatch.setattr(registration.time, "monotonic", lambda: monotonic)
    monkeypatch.setattr(registration.time, "sleep", advance)
    refused(world)
    assert world.marker_ops == ["directory", receipt(), "deleted"] and not world.queries
    assert world.blobs[PACKET] == world.pending


def test_marker_expiry_is_integer_utc_and_includes_time_spent_publishing(world):
    world.now += 0.75
    world.on_open = lambda: setattr(world, "now", world.now + 9)
    refused(world)
    assert world.marker_ops == ["directory", receipt(), "deleted"]
    assert world.now == NOW + 150


def test_invalid_clock_never_publishes_a_marker(world):
    world.now = -1
    refused(world)
    assert world.marker_ops == ["directory"] and PACKET not in world.blobs


def test_delayed_create_does_not_authorize_a_commit_before_its_acknowledgment(world):
    def raced():
        world.now += 1
        world.deliver()

    world.on_open = raced
    refused(world)
    assert world.marker_ops == ["directory", receipt(), "deleted"]
    assert any(query.startswith("DESCRIBE HISTORY") for query in world.queries)


def test_operator_can_approve_and_upload_after_a_genuine_wait(world, monkeypatch):
    world.on_open = None
    world.actions.clear()

    def delayed(seconds):
        world.now += seconds
        assert world.blobs[MARKER] == receipt()
        assert not world.queries and PACKET not in world.blobs
        if world.now == NOW + 144:
            world.approve()
            world.commit["committed_ms"] = world.now * 1000
        if world.now == NOW + 147:
            world.deliver()

    monkeypatch.setattr(registration.time, "sleep", delayed)
    world.register()
    assert world.now == NOW + 147
    assert world.marker_ops == ["directory", receipt(), "deleted"]
    assert world.blobs[PROFILE] == encode(world.profile) and world.blobs[PACKET] == world.pending


def test_unrecognized_registration_arguments_are_never_logged(world, capsys):
    sys.argv.extend(["--registration", PRIVATE])
    with pytest.raises(SystemExit) as exc:
        registration.main()
    assert exc.value.code != 0
    assert capsys.readouterr() == ("", "")
    assert not world.reads and not world.writes


def test_no_late_read_or_retry_of_an_unreadable_packet(world):
    download = world.download

    def late(path):
        if path == PACKET and MARKER in world.blobs:
            world.now += 151
        return download(path)

    world.download = late
    refused(world)
    assert not world.queries and world.marker_ops == ["directory", receipt(), "deleted"]


@pytest.mark.parametrize("transform", [
    lambda blob: blob + b"\n",
    lambda blob: json.dumps(json.loads(blob), indent=2).encode(),
    lambda blob: b'{"version":1,' + blob[1:],
    lambda blob: blob.replace(b'"label":"Original"', b'"label":"Original","label":"Original"'),
    lambda blob: blob.replace(b'"version":1', b'"version":true'),
    lambda blob: b"\xff",
    lambda blob: b"x" * 65537,
])
def test_even_an_audited_packet_must_be_exact_canonical_utf8(world, transform):
    world.approve(transform(world.pending))
    refused(world)
    assert not world.queries


@pytest.mark.parametrize("change", [
    lambda w: w.packet.update(version=True),
    lambda w: w.packet.update(extra="open"),
    lambda w: w.packet.update(run=int(RUN)),
    lambda w: w.packet.update(run="123"),
    lambda w: w.packet.update(revision=False),
    lambda w: w.packet.update(revision=0),
    lambda w: w.packet.update(owner=w.packet["owner"].upper()),
    lambda w: w.packet.update(owner=sha(OWNER.lower().encode())),
    lambda w: w.profile.update(workspace_id="55"),
    lambda w: w.profile.update(study_id="../other"),
    lambda w: w.profile.update(suite="envs/qa/suites/reused.yaml"),
    lambda w: w.profile.update(warehouse_id="0" * 16),
    lambda w: w.profile.update(model="openai/other.cap_gateway.coding_astra"),
    lambda w: w.profile.update(protected=["original.sales.key"]),
    lambda w: w.profile.update(minutes=241),
    lambda w: w.profile.update(expires_at=NOW + 30 * 60),
    lambda w: w.profile.update(expires_at=NOW + 86401),
    lambda w: w.profile["readers"][0].update(temporary_group_id="5"),
    lambda w: w.profile["readers"][0].update(application_id=RIGHT),
    lambda w: w.profile["readers"][1].update(tables=["original.sales.other"]),
    lambda w: w.profile["readers"][0].update(label="app-operator"),
    lambda w: w.profile["readers"][0].update(token=PRIVATE),
])
def test_no_packet_can_expand_enrollment(world, change):
    change(world)
    world.approve()
    refused(world)


def test_no_temporary_reader_even_when_the_general_enrollment_schema_accepts_it(world):
    w = world
    w.profile["readers"][0].pop("application_id")
    w.profile["readers"][0]["temporary_group_id"] = "61"
    w.approve()
    refused(w)
    assert not w.queries


@pytest.mark.parametrize("change", [
    lambda w: w.actions.clear(),
    lambda w: w.actions.append(w.audit),
    lambda w: w.audit.update(clicked_by=OWNER.lower()),
    lambda w: w.audit.update(action_name="approve_reader_access"),
    lambda w: w.audit.update(target_resource="studio-readers"),
    lambda w: w.audit.update(params_summary="one measurement"),
    lambda w: w.audit.update(status="started"),
    lambda w: w.audit.update(params_sha256=sha(encode(w.profile))),
    lambda w: w.audit.update(confirm_token_id="unrelated"),
    lambda w: w.audit.update(version=None),
    lambda w: w.audit.update(version=30),
    lambda w: w.commits.clear(),
    lambda w: w.commits.append(w.commit),
    lambda w: w.commit.update(userId="invalid"),
    lambda w: w.commit.update(userName=CI),
    lambda w: w.commit.update(operation="UPDATE"),
    lambda w: w.commit.update(operationParameters={"mode": "Overwrite"}),
    lambda w: w.commit.update(committed_ms=(NOW - 600) * 1000),
    lambda w: w.commit.update(committed_ms=NOW * 1000 + 1),
    lambda w: w.user.update(active=False),
    lambda w: w.user.update(id="58"),
    lambda w: w.user.update(userName=OWNER.lower()),
    lambda w: w.pins["approvers_group"].update(name="cap-approvers-123-qa"),
    lambda w: w.pins["approvers_group"].update(id="999"),
    lambda w: w.deployment["settings"]["tasks"][0]["python_wheel_task"]["parameters"].extend(["--approvers-group", "333"]),
    lambda w: w.deployment["settings"]["tasks"][0]["python_wheel_task"]["parameters"].append("--approvers-group=98"),
    lambda w: w.deployment["settings"].update(tags={}),
    lambda w: w.deployment.update(run_as_user_name=LEFT),
    lambda w: w.approvers.update(id="42"),
    lambda w: w.approvers.update(members=[{"value": "57", "$ref": "Groups/57"}]),
    lambda w: w.approvers.update(members=[{"value": "57", "$ref": "Users/58"}]),
    lambda w: w.admins.update(members=[{"value": "57", "$ref": "ServicePrincipals/57"}]),
    lambda w: w.admins.update(members=[{"value": "58", "$ref": "Users/57"}]),
    lambda w: w.admins.update(members=[]),
])
def test_neither_the_job_creator_nor_a_packet_authenticates_the_author(world, change):
    world.run["creator_user_name"] = OWNER
    change(world)
    refused(world)


def test_approval_binds_every_packet_byte(world):
    world.profile["minutes"] += 1
    world.pending = encode(world.packet)
    refused(world)
    assert set(world.reads) == {PACKET, MARKER} and world.queries


@pytest.mark.parametrize("change", [
    lambda w: w.revisions.clear(),
    lambda w: w.revisions.insert(0, w.study),
    lambda w: w.revisions.insert(0, {**w.study, "revision_num": 5}),
    lambda w: w.study.update(owner_user="other@example.invalid"),
    lambda w: w.study.update(status="study_locked"),
    lambda w: w.study.update(status="unexpected"),
    lambda w: w.study.update(study_lock_digest="e" * 64),
    lambda w: w.study.update(claims_matrix_json='{"suite_name":"envs/prod/suites/example.yaml"}'),
    lambda w: w.study.update(purpose_brief_json='{"execution":{"kind":"data","harness":"codex","verification":"offline"}}'),
    lambda w: w.study.update(purpose_brief_json='{"execution":{"kind":"data","harness":"claude-code","verification":"live_workspace"}}'),
    lambda w: w.study.update(purpose_brief_json='{"execution":{"kind":"tool","harness":"codex","verification":"live_workspace"}}'),
    lambda w: w.study.update(value_card_json='{"claims":[{"pre_registered_claim":"baseline"}]}'),
    lambda w: w.study.update(arms_plan_json='{"baseline_only":true,"job_key":"cap_harbor_codex"}'),
    lambda w: w.study.update(arms_plan_json='{"job_key":"cap_harbor_codex","current_model":"other"}'),
    lambda w: w.runner.update(run_as_user_name=LEFT),
    lambda w: w.runner["settings"].update(name="different-runner"),
    lambda w: w.runner["settings"]["tasks"][0]["python_wheel_task"]["parameters"].append("--trial-client-id"),
])
def test_exact_latest_unsealed_live_comparison_and_current_runner_are_required(world, change):
    change(world)
    refused(world)
