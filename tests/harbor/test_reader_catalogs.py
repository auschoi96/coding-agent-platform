"""Read-only catalog isolation through cap-known-answer with synthetic SDK transports."""

import json
import logging
import traceback
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import call

import pytest
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import catalog, jobs, sql

import test_ontology_access as access
from cap_harbor import known_answer, reader_catalogs, reader_smoke
from test_ontology_access import EVAL, PRIVATE, REFERENCE, TRIAL
from test_reader_checks import PRIVATE as SDK_PRIVATE
from test_reader_checks import _Transport, _statement
from test_reader_smoke import DENIAL, SUCCESS, WH

env, cleanup, readers = access.env, access.cleanup, access.readers
MODE = "reader-catalogs-v1"
FIXTURE = "a71390ce" * 4
MARKER_NONCE = "61b38fd2" * 4
IDS = {
    "a": "cccccccc-1234-4321-abcd-111111111111",
    "b": "aaaaaaaa-1234-4321-abcd-222222222222",
    "key": "bbbbbbbb-1234-4321-abcd-333333333333",
}
CATALOGS = {side: f"cap_readcheck_42_{FIXTURE}_{side}" for side in IDS}
TABLES = {side: f"{name}.probe.marker" for side, name in CATALOGS.items()}
OWN = {"eval": "a", "trial": "b"}
STATEMENTS = [{
    "statement": "SELECT 1 FROM IDENTIFIER(:target) WHERE FALSE LIMIT 0", "row_limit": 1,
    "warehouse_id": WH, "wait_timeout": "50s", "on_wait_timeout": "CANCEL",
    "parameters": [{"name": "target", "value": f"`{name}`.`probe`.`marker`"}],
} for name in CATALOGS.values()]


@pytest.fixture
def probe(env, readers, monkeypatch):
    # The shared SDK transport expects workspace 42. Keep the run ID distinct.
    env.w.get_workspace_id.return_value = 42
    readers.run.run_id = readers.run.job_run_id = 84
    readers.args[readers.args.index("--job-run-id=42")] = "--job-run-id=84"
    readers.args[readers.args.index("--sandbox-check=readers-v1")] = "--sandbox-check=" + MODE
    next(p for p in readers.run.job_parameters if p.name == "sandbox_check").value = MODE
    readers.permit.update(purpose=MODE, workspace_id="42", run_id="84", expires_at=1000,
                          fixture=FIXTURE, table_ids=list(IDS.values()))
    env.w.warehouses.list.return_value = [sql.EndpointInfo(name="other", id=PRIVATE), sql.EndpointInfo(name="cap-evals", id=WH)]
    clients = {"eval": env.w, "trial": env.trial}
    apis = {}
    for role, client in clients.items():
        side = OWN[role]
        client.config.workspace_id = "42"
        apis[role] = _Transport([TABLES[side]], client.config)
        client.tables.get.return_value = catalog.TableInfo(
            full_name=TABLES[side], table_id=IDS[side], table_type=catalog.TableType.MANAGED,
            data_source_format=catalog.DataSourceFormat.DELTA, comment=f"cap-readcheck-{MARKER_NONCE}-{side}",
        )
    # Exercise both explicit PERMISSION_DENIED and a negative exists reply.
    apis["eval"].visible[TABLES["b"]] = False
    apis["trial"].visible[TABLES["key"]] = False

    def short(client, *, timeout_seconds):
        assert timeout_seconds == 55 and client in (env.w, env.trial)
        return apis["eval" if client is env.w else "trial"]

    monkeypatch.setattr(reader_smoke, "_short_timeout_api_client", short)
    monkeypatch.setattr(reader_catalogs, "_short_timeout_api_client", short)
    return SimpleNamespace(env=env, clients=clients, apis=apis, args=readers.args)


def _run(probe, capsys, failed=None):
    if failed:
        with pytest.raises(RuntimeError) as exc:
            known_answer.main(probe.args)
        assert str(exc.value) == f"SANDBOX_CHECK_UNAVAILABLE: {failed}"
        assert exc.value.__context__ is None and PRIVATE not in "".join(traceback.format_exception(exc.value))
    else:
        assert known_answer.main(probe.args) is None
    out, err = capsys.readouterr()
    assert not err and out.startswith("CAP_READER_CATALOGS_V1 ") and out.count("\n") == 1
    assert all(value not in out for value in (PRIVATE, SDK_PRIVATE, EVAL, TRIAL, REFERENCE, WH, FIXTURE, MARKER_NONCE, *IDS.values()))
    report = json.loads(out.split(" ", 1)[1])
    assert set(report) == {"status", "steps"} and report["status"] == ("failed" if failed else "passed")
    for step in report["steps"].values():
        assert set(step) == {"code", "elapsed_ms"} and step["elapsed_ms"] >= 0

    # No writes, Sandbox calls, model work or suite reporting, even after a failure.
    known_answer.run_known_answer_check.assert_not_called()
    probe.env.known.assert_not_called()
    for role, client in probe.clients.items():
        allowed = {"current_user.me", "tables.get"}
        if role == "eval":
            allowed.update({"jobs.get_run", "jobs.get", "get_workspace_id", "files.download",
                            "secrets_uc.get_secret", "warehouses.list"})
        assert {name for name, _, _ in client.method_calls} <= allowed
        assert client.tables.get.call_args_list == [call(full_name=TABLES[OWN[role]])] * client.tables.get.call_count
        api = probe.apis[role]
        assert not api.cancelled and not api.polled
        assert all(body in STATEMENTS for body in api.statements)
        assert set(api.catalogs) <= set(CATALOGS.values()) and set(api.tables) <= set(TABLES.values())
        for stream in api.streams:
            stream.read.assert_not_called()
            stream.close.assert_called_once_with()
    return {key: step["code"] for key, step in report["steps"].items()}


def test_exact_reader_matrix_without_writes(env, probe, capsys):
    codes = _run(probe, capsys)
    assert all(codes[key] == "ok" for key in ("trial_identity", "eval_table_identity", "trial_table_identity"))
    env.w.files.download.assert_called_once_with("/Volumes/example/cap_evals/study_config/sandbox-cleanup-84.json")
    env.w.secrets_uc.get_secret.assert_called_once_with(REFERENCE, include_value=True)
    env.client.assert_called_once()
    env.trial.current_user.me.assert_called_once()
    env.w.warehouses.list.assert_called_once_with()
    for role, own in OWN.items():
        api = probe.apis[role]
        assert probe.clients[role].tables.get.call_count == 2
        assert sorted(api.catalogs) == sorted(CATALOGS.values())
        assert sorted(api.tables) == sorted(TABLES.values())
        assert len(api.statements) == 3 and all(body in api.statements for body in STATEMENTS)
        for side in IDS:
            observed = tuple(codes[f"{role}_{side}_{kind}"] for kind in ("sql", "catalog", "table"))
            assert observed == (("readable", "visible", "visible") if side == own else ("sql_denied", "hidden", "hidden"))


@pytest.mark.parametrize("change,code", [
    (dict(purpose="readers-v1"), "unavailable"), (dict(run_id="85"), "unavailable"),
    (dict(workspace_id="43"), "unavailable"), (dict(extra=PRIVATE), "unavailable"),
    (dict(expires_at=125), "unavailable"), (dict(expires_at=1001), "unavailable"),
    (dict(fixture="0" * 32), "invalid_fixture"), (dict(fixture=FIXTURE.upper()), "invalid_fixture"),
    (dict(fixture=FIXTURE[:-1]), "invalid_fixture"), (dict(table_ids=list(IDS.values())[:2]), "invalid_fixture"),
    (dict(table_ids=[IDS["a"], IDS["b"], IDS["a"]]), "invalid_fixture"),
    (dict(table_ids=[IDS["a"], IDS["b"], IDS["key"].upper()]), "invalid_fixture"),
    (dict(table_ids=[IDS["a"], IDS["b"], "00000000-0000-0000-0000-000000000000"]), "invalid_fixture"),
])
def test_exact_permit_before_trial_access(env, probe, readers, capsys, change, code):
    readers.permit.update(change)
    assert _run(probe, capsys, failed="permit")["permit"] == code
    env.w.secrets_uc.get_secret.assert_not_called()
    env.client.assert_not_called()
    env.w.warehouses.list.assert_not_called()


@pytest.mark.parametrize("mode", ["cleanup-v1", "readers-v1"])
def test_fixture_fields_cannot_authorize_other_maintenance(env, probe, readers, capsys, mode):
    readers.args[readers.args.index("--sandbox-check=" + MODE)] = "--sandbox-check=" + mode
    next(p for p in readers.run.job_parameters if p.name == "sandbox_check").value = mode
    readers.permit["purpose"] = mode
    with pytest.raises(RuntimeError, match="SANDBOX_CHECK_UNAVAILABLE: permit"):
        known_answer.main(probe.args)
    out, err = capsys.readouterr()
    assert not err and (not out if mode == "cleanup-v1" else out.startswith("CAP_READER_SMOKE_V1 "))
    env.w.secrets_uc.get_secret.assert_not_called()
    env.client.assert_not_called()
    env.api.create_sandbox.assert_not_called()
    known_answer.run_known_answer_check.assert_not_called()


def test_repair_cannot_reuse_permit(env, probe, readers, capsys):
    readers.run.repair_history = [jobs.RepairHistoryItem(type=jobs.RepairHistoryItemType.REPAIR)]
    assert _run(probe, capsys, failed="permit")["permit"] == "unavailable"
    env.w.files.download.assert_not_called()
    env.w.secrets_uc.get_secret.assert_not_called()


@pytest.mark.parametrize("extra,code", [("--suite=other.yaml", "unavailable"), ("--model=other", "invalid_binding")])
def test_no_suite_or_model_override(env, probe, capsys, extra, code):
    probe.args.append(extra)
    assert _run(probe, capsys, failed="job_binding")["job_binding"] == code
    env.w.files.download.assert_not_called()
    env.w.secrets_uc.get_secret.assert_not_called()


def test_wrong_trial_principal_stops_before_warehouse(env, probe, capsys):
    env.trial.current_user.me.return_value.user_name = EVAL
    assert _run(probe, capsys, failed="trial_identity")["trial_identity"] == "identity_unverified"
    env.w.warehouses.list.assert_not_called()


@pytest.mark.parametrize("during", ["secret", "client"])
def test_identity_work_stops_immediately_at_expiry(env, probe, capsys, monkeypatch, during):
    boundary = env.w.secrets_uc.get_secret if during == "secret" else env.client
    monkeypatch.setattr(access.sandbox_check.time, "time", lambda: 1000 if boundary.called else 125)
    codes = _run(probe, capsys, failed="trial_identity")
    assert codes["trial_identity"] == "unavailable" and boundary.called
    if during == "secret":
        env.client.assert_not_called()
    env.trial.current_user.me.assert_not_called()
    env.w.warehouses.list.assert_not_called()


def test_expiry_after_first_statement_stops_requests(probe, capsys, monkeypatch):
    jobs = probe.env.w.jobs.get_run
    before = []
    probe.apis["eval"].first = lambda: before.append(jobs.call_count)
    monkeypatch.setattr(access.sandbox_check.time, "time", lambda: 1000 if probe.apis["eval"].statements else 125)
    codes = _run(probe, capsys, failed="eval_a_catalog")
    assert codes["eval_a_sql"] == "readable" and codes["eval_a_catalog"] == "unavailable"
    assert before == [jobs.call_count] and "eval_a_table" not in codes and "recheck" not in codes
    assert sum(len(api.statements) for api in probe.apis.values()) == 1
    assert all(not api.catalogs and not api.tables for api in probe.apis.values())


def test_swapped_ids_block_all_probes(probe, readers, capsys):
    readers.permit["table_ids"] = [IDS["b"], IDS["a"], IDS["key"]]
    assert _run(probe, capsys, failed="eval_table_identity")["eval_table_identity"] == "identity_changed"
    assert all(not api.statements and not api.catalogs and not api.tables for api in probe.apis.values())


@pytest.mark.parametrize("marker", [f"cap-readcheck-{MARKER_NONCE}-a", f"cap-readcheck-{MARKER_NONCE.upper()}-b"])
def test_matching_uuid_does_not_excuse_a_wrong_marker(env, probe, capsys, marker):
    env.trial.tables.get.return_value.comment = marker
    assert _run(probe, capsys, failed="trial_table_identity")["trial_table_identity"] == "identity_changed"
    assert all(not api.statements for api in probe.apis.values())


def test_table_replacement_invalidates_successful_decisions(env, probe, capsys):
    original = env.trial.tables.get.return_value
    env.trial.tables.get.side_effect = [original, replace(original, table_id=IDS["key"])]
    codes = _run(probe, capsys, failed="recheck")
    assert codes["trial_key_table"] == "hidden" and codes["recheck"] == "identity_changed"


@pytest.mark.parametrize("reply,code", [
    (_statement(SUCCESS), "unexpected_read"),
    (_statement({**DENIAL, "sql_state": None}), "unavailable"),
    (PermissionDenied(PRIVATE, error_code="PERMISSION_DENIED"), "api_denied"),
])
def test_false_exists_needs_independent_sql_denial(probe, capsys, reply, code):
    probe.apis["trial"].responses[TABLES["key"]] = reply
    codes = _run(probe, capsys, failed="trial_key_sql")
    assert codes["trial_key_sql"] == code and codes["trial_key_table"] == "unavailable"


@pytest.mark.parametrize("reply,code", [
    (_statement(DENIAL), "unexpected_denial"),
    (_statement(SUCCESS, result={"data_array": [[PRIVATE]]}), "unavailable"),
])
def test_own_sql_requires_zero_row_success_even_with_visible_metadata(probe, capsys, reply, code):
    probe.apis["eval"].responses[TABLES["a"]] = reply
    codes = _run(probe, capsys, failed="eval_a_sql")
    assert codes["eval_a_sql"] == code and codes["eval_a_table"] == "visible"


@pytest.mark.parametrize("kind,target,reply,code", [
    ("catalog", CATALOGS["b"], True, "unexpected_visibility"),
    ("table", TABLES["b"], True, "unexpected_visibility"),
    ("catalog", CATALOGS["b"], PermissionDenied(PRIVATE, error_code="UNKNOWN"), "api_inconclusive"),
    ("catalog", CATALOGS["b"], NotFound(PRIVATE), "not_found"),
    ("table", TABLES["b"], None, "unavailable"),
])
def test_sql_denial_does_not_establish_hidden_metadata(probe, capsys, caplog, kind, target, reply, code):
    probe.apis["eval"].visible[target] = reply
    probe.apis["eval"].first = lambda: logging.getLogger("databricks.sdk").critical(PRIVATE)
    step = "eval_b_" + kind
    codes = _run(probe, capsys, failed=step)
    assert codes["eval_b_sql"] == "sql_denied" and codes[step] == code
    assert PRIVATE not in caplog.text
