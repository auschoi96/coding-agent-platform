"""First use never provisions an identity or substitutes admin access for a missing role."""

import json
import time
from types import SimpleNamespace as Row

import pytest
from databricks.sdk.errors import NotFound, PermissionDenied

from harnessops import cli, onboarding as setup


class Api:
    def __init__(self):
        self.permissions = {}
        self.calls = []
        self.group = {
            "displayName": "cap-approvers-123-prod",
            "members": [{"$ref": "Users/9", "value": "9"}],
        }

    def do(self, method, path, query=None):
        self.calls.append((method, path, query))
        assert method == "GET"
        if path == "/api/2.0/account/scim/v2/Groups/50":
            return self.group
        assert path.startswith("/api/2.1/unity-catalog/effective-permissions/")
        assert set(query) == {"principal"}
        principal = query["principal"]
        if principal == "trial" and path.split("/")[-2] in (
            "table",
            "volume",
            "secret",
        ):
            if (principal, path.split("/")[-1]) not in self.permissions:
                return {}
        if principal == "member":
            principal = "cap-approvers-123-prod"
        grants = self.permissions.get(
            (principal, path.split("/")[-1]), ["ALL_PRIVILEGES"]
        )
        if grants is None:
            raise PermissionDenied("untrusted text")
        return {
            "privilege_assignments": [
                {
                    "principal": principal,
                    "privileges": [{"privilege": p} for p in grants],
                }
            ]
        }


def permissions(value, sp=None, group=None):
    return Row(
        group_name=group,
        service_principal_name=sp,
        all_permissions=[Row(permission_level=Row(value=value))],
    )


class SetupWorkspace:
    def __init__(self):
        self.api_client = Api()
        self.config = Row(host="https://workspace.example.invalid")
        self.current_user = Row(me=lambda: Row(id="9"))
        self.apps = Row(
            get=lambda name: Row(
                service_principal_id="364",
                service_principal_client_id="client",
                user_api_scopes=[],
                effective_user_api_scopes=[
                    "sql",
                    "workspace.workspace:read",
                    "files.files",
                    "ai-gateway",
                ],
            )
        )
        self.groups = Row(
            list=lambda **kw: [Row(id="65")],
            get=lambda n: Row(
                display_name="cap-benchmark-runners-prod", members=[Row(value="364")]
            ),
        )
        self.service_principals = Row(
            list=lambda filter: [Row(id=filter.split('"')[1])],
            get=lambda name: Row(
                active=True,
                display_name=name,
                application_id=name.removeprefix("cap-"),
                entitlements=[
                    Row(value="workspace-access"),
                    Row(value="databricks-sql-access"),
                ],
            ),
        )
        self.trial = "trial"
        self.jobs = Row(
            list=lambda name: [Row(job_id=name)],
            get=self.get_job,
            get_permissions=lambda job_id: Row(
                access_control_list=[
                    permissions("CAN_MANAGE_RUN", group="cap-benchmark-runners-prod")
                ]
            ),
        )
        self.warehouses = Row(
            list=lambda: [Row(name="cap-evals", id="wh")],
            get_permissions=lambda w: Row(
                access_control_list=[
                    permissions("CAN_USE", sp="trial"),
                    permissions("CAN_USE", sp="eval"),
                ]
            ),
        )

    def get_workspace_id(self):
        return "123"

    def get_job(self, job_id):
        deploy = job_id == "cap-deploy-prod"
        params = (
            ["--approvers-group", "50"] if deploy else ["--trial-client-id", self.trial]
        )
        return Row(
            job_id=job_id,
            run_as_user_name="ci" if deploy else "eval",
            settings=Row(
                name=job_id,
                tasks=[
                    Row(
                        task_key=setup._JOBS.get(job_id),
                        python_wheel_task=Row(parameters=params),
                    )
                ],
            ),
        )


class Service:
    workspace_id = "123"
    workspace_url = "https://workspace.example.invalid"
    user = "member"
    features = ["studio"]

    def get(self, path):
        return {
            "/api/cc/context": {
                "user": "member",
                "workspaceId": "123",
                "catalog": "test_kit",
                "target": "prod",
                "evalAppId": "eval",
            },
            "/api/cc/studies": {"canEdit": True},
            "/api/cc/actions/status": {
                "auditTableReady": True,
                "allowEvalLaunch": True,
            },
            "/api/cc/studies/pilot": {
                "study": {
                    "study_id": "pilot",
                    "revision_num": 1,
                    "purpose_brief": {"execution": {"kind": "data"}},
                }
            },
            "/api/cc/studies/pilot/reader-access": {"state": "missing"},
        }[path]


@pytest.fixture
def workspace(monkeypatch):
    ws = SetupWorkspace()
    monkeypatch.setattr(setup, "_workspace", lambda *args: ws)
    monkeypatch.setattr(setup, "_human", lambda w: "member")
    monkeypatch.setattr(setup, "Client", lambda **kwargs: Service())
    return ws


def get_report(capsys, *args, code=3):
    assert cli.main(["--profile", "team", "--format", "json", *args]) == code
    return json.loads(capsys.readouterr().out)


def test_first_use_checks_distinct_jobs_and_grants_without_reading_secrets(
    workspace, capsys
):
    result = get_report(capsys, code=0)
    assert result["state"] == "checked"
    assert {row["role"] for row in result["checks"]} >= {
        "user",
        "app",
        "workspace",
        "cap-eval",
        "cap-trial",
        "cap-ci",
    }
    assert all(row["status"] == "verified" for row in result["checks"])
    assert workspace.api_client.calls
    assert all(
        method == "GET"
        and ("effective-permissions" in path or path.endswith("/Groups/50"))
        for method, path, _ in workspace.api_client.calls
    )


@pytest.mark.parametrize("err", [NotFound, PermissionDenied])
def test_missing_kit_or_app_access_has_actionable_first_step(workspace, capsys, err):
    def fail(name):
        raise err("example private error")

    workspace.apps = Row(get=fail)
    report = get_report(capsys, "setup")
    assert (
        report["state"] == "needs_setup" and "CAN_USE" in report["checks"][-1]["next"]
    )
    assert "private" not in json.dumps(report)
    assert not workspace.api_client.calls


def test_mismatched_trial_binding_inherited_permissions_and_missing_grant(
    workspace, capsys
):
    workspace.trial = "eval"
    workspace.api_client.permissions["trial", "test_kit.cap_gateway.coding_codex"] = []
    workspace.api_client.permissions["eval", "test_kit.cap_secrets.cap_trial_oauth"] = (
        None
    )
    workspace.api_client.group["members"] = [{"$ref": "Groups/9", "value": "9"}]
    result = get_report(capsys, "setup")
    assert "untrusted text" not in json.dumps(result)
    states = {entry["requirement"]: entry["status"] for entry in result["checks"]}
    assert states["cap-harbor-codex runner and CAN_MANAGE_RUN"] == "missing"
    assert states["READ_SECRET on test_kit.cap_secrets.cap_trial_oauth"] == "unverified"
    assert states["EXECUTE on test_kit.cap_gateway.coding_codex"] == "missing"
    assert states["EXECUTE on test_kit.cap_gateway.coding_default"] == "verified"
    assert "EXECUTE on test_kit.cap_gateway.coding_astra" not in states
    assert states["Direct human membership for benchmark installation"] == "missing"
    assert any(
        row["role"] == "user"
        and row["requirement"] == "USE_CATALOG on test_kit"
        and row["status"] == "unverified"
        for row in result["checks"]
    )
    assert states["SELECT MODIFY on test_kit.cap_evals.study_specs_v1"] == "unverified"


def test_unexpected_trial_privilege_is_a_failure():
    ws = Row(
        api_client=Row(
            do=lambda *a, **kw: {
                "privilege_assignments": [
                    {"principal": "trial", "privileges": [{"privilege": "SELECT"}]}
                ]
            }
        )
    )
    assert (
        setup._grant(
            ws,
            "trial",
            "table",
            "kit.cap_evals.harbor_trials",
            "SELECT MODIFY",
            forbidden=True,
        )
        is False
    )


def test_an_unregistered_reader_pair_cannot_pass_setup(workspace, capsys):
    result = get_report(capsys, "setup", "--study", "pilot")
    assert result["state"] == "needs_setup"
    assert any("eval access" in row.get("next", "") for row in result["checks"])


@pytest.mark.parametrize("preflight", [True, False])
def test_setup_reports_metastore_once_before_model_group_setup(workspace, capsys, monkeypatch, preflight):
    service = Service()
    original = service.get
    calls = []

    def get(path):
        calls.append(path)
        if path.endswith("/reader-access"):
            block = {"state": "blocked", "issue": "metastore"}
            if preflight:
                block = {"state": "approved", "preflight": {**block, "run": "111", "seconds": 2}}
            return {"studyId": "pilot", "revision": 1, "detail": "private-error", **block}
        if path.endswith("/launch-history"):
            return {"studyId": "pilot", "revision": 1, "studyLockDigest": "a"*64, "valueCardDigest": "b"*64,
                    "launches": [{"kind": "known_answer", "runId": "111", "status": "failed"}]}
        result = original(path)
        if preflight and "study" in result:
            result["study"].update(study_lock_digest="a"*64, value_card_digest="b"*64)
        return result

    service.get = get
    monkeypatch.setattr(setup, "Client", lambda **kwargs: service)
    result = get_report(capsys, "setup", "--study", "pilot")
    assert result["state"] == "needs_setup"
    assert calls.count("/api/cc/studies/pilot/reader-access") == 1
    assert calls.count("/api/cc/studies/pilot/launch-history") == int(preflight)
    assert any("cannot isolate metadata" in r.get("next", "") and r["status"] == "missing" for r in result["checks"])
    assert "private-error" not in json.dumps(result) and "--connect-group" not in json.dumps(result)


@pytest.mark.parametrize("profile", ["missing", "restricted", "controlled", "legacy", "expired"])
def test_setup_under_broad_ownership_distinguishes_pending_scope_from_registered_policy(profile, codex_reader_plan):
    client = Service()
    original = client.get
    calls = []

    def read(path):
        calls.append(path)
        if path.endswith("/reader-access"):
            access = {"state": "missing", "studyId": "pilot", "revision": 1, "protectedGrading": True,
                      "broadMetastoreOwner": True}
            if profile != "missing":
                access.update(state="available", pair="a"*64, plan={"arms": [{"reader_pair": "a"*64}]},
                              readers=[{"mode": "existing"}]*2)
            if profile in {"restricted", "controlled", "expired"}:
                access.update(restrictedSandbox=True, minutes=30,
                              expiresAt=int(time.time()) + (1200 if profile == "expired" else 7200))
            if profile == "controlled":
                access.update(controlledQuery=True, plan=codex_reader_plan(access["pair"]))
            return access
        result = original(path)
        if "study" in result:
            result["study"].update(status="draft", claims_matrix={"rows": [{"protected_answer": {"question_id": "q"}}]})
            result["study"]["purpose_brief"]["execution"].update(verification="live_workspace", harness="codex")
        return result

    client.get = read
    report = setup.Report()
    setup._delegated(report, client, "pilot", "test_kit")
    assert calls.count("/api/cc/studies/pilot/reader-access") == 1
    summary = report.summary()
    if profile in ("restricted", "controlled"):
        expected = setup.CONTROLLED_QUERY_NOTICE if profile == "controlled" else setup.RESTRICTED_SANDBOX_NOTICE
        assert expected in summary["scope"]
        assert summary["state"] == "checked" and "verified Sandbox" not in json.dumps(summary)
    elif profile == "expired":
        assert summary["state"] == "needs_setup" and "expiry" in json.dumps(summary)
    else:
        assert summary["state"] == "needs_setup" and "--prepare-readers" in json.dumps(summary)
        assert ("eval reuse" in json.dumps(summary)) == (profile == "legacy")


def test_managed_mcp_checks_share_parents_and_never_guess_group_access(workspace):
    report = setup.Report()
    workspace.api_client.permissions["trial", "kit.tools.search"] = []
    plan = {"arms": [{"mcp_servers": "kit.tools.search,kit.tools.lookup"}, {"mcp_servers": "kit.tools.search"}]}
    setup._trial_resources(report, workspace, plan, "trial")
    assert len(workspace.api_client.calls) == 4
    assert all(method == "GET" and query == {"principal": "trial"} for method, _, query in workspace.api_client.calls)
    assert {row["requirement"]: row["status"] for row in report.rows} == {
        "USE_CATALOG on kit": "verified", "USE_SCHEMA on kit.tools": "verified",
        "EXECUTE on kit.tools.search": "unverified", "EXECUTE on kit.tools.lookup": "verified",
    }
    workspace.api_client.calls.clear()
    setup._trial_resources(report, workspace, {"arms":[{"reader_pair":"opaque","mcp_servers":"kit.tools.lookup"}]}, "trial")
    setup._trial_resources(report, workspace, {"arms":[{"mcp_servers":"kit.tools.lookup,../../private"}]}, "trial")
    assert not workspace.api_client.calls and "private" not in json.dumps(report.rows)


@pytest.mark.parametrize("state", ["released", "blocked", "attention"])
def test_stale_reader_review_cannot_clear_or_misdiagnose_a_new_run(state):
    service = Service()
    read = service.get
    def get(path):
        if path.endswith("/reader-access"):
            check = {"run":"111", "state":state, "seconds":2}
            if state != "released":
                check["issue"] = "cleanup" if state == "attention" else "membership"
            return {"studyId":"pilot", "revision":1,"state":"approved","preflight":check}
        if path.endswith("/launch-history"):
            return {"studyId":"pilot","revision":1, "studyLockDigest":"a"*64,"valueCardDigest":"b"*64,
                    "launches":[{"kind":"known_answer","runId":"222","status":"failed"}]}
        result = read(path)
        if "study" in result:
            result["study"].update(study_lock_digest="a"*64, value_card_digest="b"*64)
        return result

    service.get = get
    report = setup.Report()
    setup._delegated(report, service, "pilot", "test_kit")
    status, = (r for r in report.rows if r["requirement"] == "Reader verification and cleanup")
    assert status["status"] == ("missing" if state == "attention" else "unverified")
    assert "membership" not in status["next"] and "released" not in status["next"]
    assert ("cleanup" in status["next"].lower()) == (state=="attention")


@pytest.mark.parametrize(
    ("job", "model"),
    [("cap_harbor_codex", "coding_codex"), ("cap_harbor_regression", "coding_default")],
)
def test_inherited_job_model_is_resolved_for_permission_reviews(job, model):
    service = Service()
    original = service.get
    service.get = lambda path: (
        {"study": {"study_id": "demo", "arms_plan": {"job_key": job}}}
        if path.endswith("/demo")
        else original(path)
    )
    assert setup._delegated(setup.Report(), service, "demo", "test_kit") == {model}


def test_runner_needs_warehouse_and_receipt_writes_even_if_trial_can_run(
    workspace, capsys
):
    workspace.warehouses.get_permissions = lambda w: Row(
        access_control_list=[permissions("CAN_USE", sp="trial")]
    )
    workspace.api_client.permissions[
        "eval", "test_kit.cap_evals.study_calibration_v1"
    ] = ["SELECT"]
    workspace.api_client.permissions[
        "trial", "test_kit.cap_evals.harbor_gate_metric_results"
    ] = ["MODIFY"]
    report = get_report(capsys, "setup")
    assert report["state"] == "needs_setup"
    checks = {(r["role"], r["requirement"]): r["status"] for r in report["checks"]}
    assert checks["cap-trial", "CAN_USE on the kit SQL warehouse"] == "verified"
    assert checks["cap-eval", "CAN_USE on the kit SQL warehouse"] == "missing"
    assert (
        checks["cap-eval", "SELECT MODIFY on test_kit.cap_evals.study_calibration_v1"]
        == "missing"
    )
    assert (
        checks[
            "cap-trial", "No privileged grant on cap_evals.harbor_gate_metric_results"
        ]
        == "missing"
    )


def test_study_checks_are_bound_to_this_kit_and_reader_registration(
    workspace, capsys, monkeypatch
):
    service = Service()
    original = service.get
    monkeypatch.setattr(setup, "Client", lambda **kwargs: service)

    def read(path):
        if path.endswith("/reader-access"):
            return {"studyId": "different", "revision": 1, "state": "approved"}
        result = original(path)
        if path.endswith("/pilot"):
            result["study"]["arms_plan"] = {
                "current_model": "openai/elsewhere.cap_gateway.coding_astra"
            }
        return result

    service.get = read
    report = get_report(capsys, "setup", "--study", "pilot")
    checks = {e["requirement"]: e["status"] for e in report["checks"]}
    assert checks["Registered pair for this revision"] == "missing"
    assert checks["Selected model service"] == "unverified"
    assert "EXECUTE on test_kit.cap_gateway.coding_astra" not in checks
