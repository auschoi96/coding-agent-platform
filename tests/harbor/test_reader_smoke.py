"""Exercise readers-v1 through the known-answer entry point with synthetic SDK transports only."""

import json
import logging
import re
import time
import traceback
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import catalog, sql

import test_ontology_access as access
from cap_harbor import known_answer, reader_smoke
from test_ontology_access import EVAL, PRIVATE, REFERENCE, TRIAL

env, cleanup, readers = access.env, access.cleanup, access.readers
WH = "b" * 16
TABLE_ID = "11111111-2222-3333-4444-555555555555"
SUCCESS = {"state": "SUCCEEDED"}
DENIAL = {"state": "FAILED", "sql_state": "42501", "error": {"error_code": "BAD_REQUEST", "message": PRIVATE}}


@pytest.fixture
def smoke(env, readers, monkeypatch):
    state = SimpleNamespace(name=None, marker=None, deleted=False, gets=0, calls=[], defect="", args=readers.args)
    w = env.w
    w.warehouses.list.return_value = [sql.EndpointInfo(name="other", id=PRIVATE), sql.EndpointInfo(name="cap-evals", id=WH)]
    w.grants.get.return_value = catalog.GetPermissionsResponse()
    w.tables.exists.return_value = catalog.TableExistsResponse(table_exists=False)

    def get(*, full_name):
        assert full_name == state.name
        state.gets += 1
        if state.defect == "delayed-create" and state.gets < 5:
            raise NotFound(PRIVATE)
        if state.deleted and state.defect != "leftover":
            raise NotFound(PRIVATE)
        return catalog.TableInfo(
            full_name=full_name, owner=PRIVATE if state.defect == "owner" else EVAL,
            created_by=PRIVATE if state.defect == "creator" else EVAL,
            table_id=TRIAL if state.defect == "replacement" and state.gets > 1 else TABLE_ID,
            table_type=catalog.TableType.MANAGED, data_source_format=catalog.DataSourceFormat.DELTA,
            comment=PRIVATE if state.defect == "marker" else state.marker,
        )

    def delete(*, full_name):
        assert full_name == state.name and state.gets >= 2
        state.deleted = True
        if state.defect == "delete-reply":
            raise TimeoutError(PRIVATE)

    w.tables.get.side_effect = get
    w.tables.delete.side_effect = delete

    def request(role, method, path, *, headers, body=None, query=None):
        if path == "/api/2.0/sql/statements" and method == "POST":
            assert body["warehouse_id"] == WH and body["wait_timeout"] == "50s"
            assert body["row_limit"] == 1 and body["on_wait_timeout"] == "CANCEL"
            param, = body["parameters"]
            name = param["value"].replace("`", "")
            assert param["name"] == "target" and re.fullmatch(r"example\.cap_evals\.cap_reader_smoke_[0-9a-f]{32}", name)
            statement = body["statement"]
            result = {"statement_id": "synthetic", "status": SUCCESS, "manifest": {"total_row_count": 0}}
            if statement.startswith("CREATE TABLE "):
                assert role == "eval" and state.name is None
                match = re.fullmatch(r"CREATE TABLE IDENTIFIER\(:target\) \(probe INT\) USING DELTA COMMENT '(cap-reader-smoke-[0-9a-f]{32})'", statement)
                state.name, state.marker = name, match[1]
                if state.defect in ("create-reply", "delayed-create"):
                    raise TimeoutError(PRIVATE)
            elif name == state.name and statement == "SELECT 1 FROM IDENTIFIER(:target) LIMIT 1":
                assert role == "eval"
                if state.defect == "nonempty":
                    result["manifest"]["total_row_count"] = 1
            else:
                assert name == state.name and statement == "SELECT 1 FROM IDENTIFIER(:target) WHERE FALSE LIMIT 0"
                state.calls.append(role)
                if role == "trial":
                    if state.defect == "api-denied":
                        raise PermissionDenied(PRIVATE, error_code="PERMISSION_DENIED")
                    if state.defect != "readable":
                        result["status"] = DENIAL if state.defect != "missing-state" else {**DENIAL, "sql_state": None}
                elif state.defect == "eval-denied":
                    result["status"] = DENIAL
            return result
        if role == "trial" and method == "GET" and path == f"/api/2.1/unity-catalog/tables/{state.name}/exists":
            state.calls.append("metadata")
            if state.defect in ("false", "visible", "api-denied", "missing-state", "readable", "replacement"):
                return {"table_exists": state.defect == "visible"}
            if state.defect == "unknown-403":
                raise PermissionDenied(PRIVATE, error_code="UNKNOWN")
            logging.getLogger("databricks.sdk").critical(PRIVATE)
            raise PermissionDenied(PRIVATE, error_code="PERMISSION_DENIED")
        pytest.fail("unexpected SDK request")

    def command(name, cmd, *, args, execution_timeout):
        assert state.deleted and execution_timeout.seconds == 40 and cmd == "/bin/bash"
        assert name == "sandboxes/" + env.api.create_sandbox.call_args.kwargs["sandbox_id"]
        assert args[1].endswith(" tools")
        state.calls.append("tools")
        return env.api.execute_command_sync.return_value

    env.api.execute_command_sync.side_effect = command

    def short(client, *, timeout_seconds):
        assert timeout_seconds == 55 and client in (w, env.trial)
        role = "eval" if client is w else "trial"
        return SimpleNamespace(_cfg=SimpleNamespace(workspace_id="50"), do=lambda *a, **kw: request(role, *a, **kw))

    monkeypatch.setattr(reader_smoke, "_short_timeout_api_client", short)
    monkeypatch.setattr(reader_smoke, "time", SimpleNamespace(monotonic=time.monotonic, sleep=Mock()))
    return state


def _run(smoke, capsys, failed=False):
    if failed:
        with pytest.raises(RuntimeError, match="SANDBOX_CHECK_UNAVAILABLE") as exc:
            known_answer.main(smoke.args)
        assert exc.value.__context__ is None and PRIVATE not in "".join(traceback.format_exception(exc.value))
    else:
        assert known_answer.main(smoke.args) is None
    out, err = capsys.readouterr()
    assert err == "" and out.startswith("CAP_READER_SMOKE_V1 ")
    assert all(value not in out for value in (PRIVATE, EVAL, TRIAL, WH, TABLE_ID, REFERENCE, smoke.name or "missing-name"))
    report = json.loads(out.split(" ", 1)[1])
    assert report["status"] == ("failed" if failed else "passed")
    assert all(step["elapsed_ms"] >= 0 for step in report["steps"].values())
    known_answer.run_known_answer_check.assert_not_called()
    return report


@pytest.mark.parametrize("reply,metadata", [("", "permission_denied"), ("false", "hidden")])
def test_single_synthetic_table_and_one_trial_sandbox(env, smoke, capsys, caplog, reply, metadata):
    smoke.defect = reply
    report = _run(smoke, capsys)
    assert PRIVATE not in caplog.text
    assert report["table_absent"] is report["sandbox_absent"] is True
    assert report["before"] == report["after"] and report["before"]["running"] == 1
    env.api.execute_command_sync.assert_called_once()
    assert smoke.calls == ["eval", "trial", "metadata", "tools"]
    assert [report["steps"][k]["code"] for k in ("eval_sql", "trial_sql", "trial_metadata", "tools")] == [
        "readable", "sql_denied", metadata, "discovered",
    ]
    env.w.files.download.assert_called_once_with("/Volumes/example/cap_evals/study_config/sandbox-cleanup-42.json")
    env.w.warehouses.list.assert_called_once_with()
    env.w.tables.exists.assert_called_once_with(full_name=smoke.name)
    env.w.tables.delete.assert_called_once_with(full_name=smoke.name)
    env.w.grants.get.assert_called_once_with(securable_type="table", full_name=smoke.name, max_results=0)
    env.w.grants.update.assert_not_called()
    env.w.secrets_uc.get_secret.assert_called_once_with(REFERENCE, include_value=True)
    env.client.assert_called_once()
    cfg = env.client.call_args.kwargs["config"]
    assert cfg.auth_type == "oauth-m2m" and cfg.client_id == TRIAL and cfg.host == access.HOST
    assert cfg.http_timeout_seconds == 55 and cfg.retry_timeout_seconds == 1
    env.trial.current_user.me.assert_called_once()
    env.w.sandbox.create_sandbox.assert_not_called()
    env.api.create_sandbox.assert_called_once()
    env.api.delete_sandbox.assert_called_once()
    assert env.api.list_sandboxes.call_count == 2 and env.api.get_sandbox.call_count == 4 and smoke.gets == 4


def test_wrong_trial_cannot_touch_warehouse_or_sandbox(env, smoke, capsys):
    env.trial.current_user.me.return_value.user_name = EVAL
    report = _run(smoke, capsys, failed=True)
    assert report["steps"]["trial_identity"]["code"] == "identity_unverified"
    env.w.warehouses.list.assert_not_called()
    env.api.list_sandboxes.assert_not_called()


@pytest.mark.parametrize("defect,step,code", [
    ("eval-denied", "eval_sql", "unexpected_denial"), ("readable", "trial_sql", "unexpected_read"),
    ("api-denied", "trial_sql", "api_denied"), ("missing-state", "trial_sql", "unavailable"),
    ("unknown-403", "trial_metadata", "api_inconclusive"), ("visible", "trial_metadata", "visible"),
    ("create-reply", "create", "timeout"), ("delayed-create", "create", "timeout"), ("delete-reply", "table_cleanup", "timeout"),
    ("nonempty", "empty", "unavailable"), ("grants", "grants", "unexpected_grants"),
])
def test_failures_still_confirm_table_cleanup(env, smoke, capsys, defect, step, code):
    smoke.defect = defect
    if defect == "grants":
        env.w.grants.get.return_value.privilege_assignments = [catalog.PrivilegeAssignment(principal=PRIVATE)]
    report = _run(smoke, capsys, failed=True)
    assert report["steps"][step]["code"] == code and report["table_absent"] is True
    env.w.tables.delete.assert_called_once_with(full_name=smoke.name)
    if step.startswith("trial"):
        assert report["sandbox_absent"] is True
    if step == "trial_sql":
        assert report["steps"]["trial_metadata"]["code"] == "false_inconclusive"


@pytest.mark.parametrize("stage", ["empty", "tools"])
def test_permit_expiry_after_start_prevents_the_next_operation_and_preserves_cleanup(env, smoke, capsys, monkeypatch, stage):
    def clock():
        expired = env.api.create_sandbox.called if stage == "tools" else env.w.grants.get.called
        return 201 if expired else 125

    monkeypatch.setattr(access.sandbox_check.time, "time", clock)
    report = _run(smoke, capsys, failed=True)
    assert report["table_absent"] is True and report["steps"][stage]["code"] == "unavailable"
    env.api.execute_command_sync.assert_not_called()
    if stage == "tools":
        env.api.delete_sandbox.assert_called_once()
        assert report["sandbox_absent"] is True
    else:
        assert not smoke.calls
        env.api.create_sandbox.assert_not_called()


@pytest.mark.parametrize("defect", ["existing", "owner", "creator", "marker", "replacement", "warehouse-missing", "warehouse-duplicate"])
def test_no_delete_on_existing_or_unverified_identity(env, smoke, capsys, defect):
    smoke.defect = defect
    if defect == "existing":
        env.w.tables.exists.return_value.table_exists = True
    if defect.startswith("warehouse"):
        env.w.warehouses.list.return_value = [] if defect.endswith("missing") else env.w.warehouses.list.return_value * 2
    report = _run(smoke, capsys, failed=True)
    assert report["table_absent"] is not True
    if defect.startswith("warehouse") or defect == "existing":
        assert smoke.name is None
    if defect == "replacement":
        assert report["steps"]["trial_metadata"]["code"] == "identity_changed"
    env.w.tables.delete.assert_not_called()
    env.api.create_sandbox.assert_not_called()


@pytest.mark.parametrize("defect", ["leftover", "tools", "sandbox", "counts"])
def test_unconfirmed_teardown_or_discovery_never_passes(env, smoke, capsys, defect):
    smoke.defect = defect
    if defect == "tools":
        env.api.execute_command_sync.return_value.stdout = PRIVATE
    if defect == "sandbox":
        env.api.delete_sandbox.side_effect = RuntimeError(PRIVATE)
    if defect == "counts":
        env.api.list_sandboxes.side_effect = [[], env.api.list_sandboxes.return_value]
    report = _run(smoke, capsys, failed=True)
    assert report["table_absent"] is (defect != "leftover")
    if defect != "leftover":
        assert report["sandbox_absent"] is (defect != "sandbox")
        assert env.api.list_sandboxes.call_count == 2
        env.api.create_sandbox.assert_called_once()
    else:
        env.api.create_sandbox.assert_not_called()
