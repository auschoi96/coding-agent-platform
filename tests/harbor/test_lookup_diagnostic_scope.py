"""Synthetic Job and approver-volume boundary for the model-free lookup diagnostic."""

import hashlib
import io
import json
import traceback
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest.mock import Mock

import pytest
from databricks.sdk.service import jobs

from cap_harbor import arms, known_answer, lookup_diagnostic as diag, native_study

VOLUME = "/Volumes/sample/cap_evals/harbor_runs"
SUITE = "envs/prod/suites/example.yaml"
DIGEST, DOMAIN, LOCK = ("a" * 64, "b" * 64, "c" * 64)
REQUEST = dict(version=1, workspace_id="50", source_job_id="123", runner_job_id="321", runs=["19", "24"],
               study_lock_digest=LOCK, suite=SUITE, study_suite_digest=DIGEST, ontology_access=DOMAIN,
               issued_at=100, expires_at=200)


@pytest.fixture
def authority(monkeypatch):
    monkeypatch.setattr(diag.time, "time", lambda: 150)
    monkeypatch.setattr(known_answer, "_check_ontology_access", Mock(side_effect=AssertionError))
    monkeypatch.setattr(known_answer, "run_known_answer_check", Mock(side_effect=AssertionError))
    monkeypatch.setattr(native_study, "validate_suite", Mock(return_value={"sample/case": ("checksum", "scope", DIGEST)}))
    params = dict(ontology_access=DOMAIN, suite=SUITE, study_suite_digest=DIGEST, study_lock_digest=LOCK, skills="",
                  study_run_kind="measurement", shipped_components="none", variant="study:explicit-components",
                  model="sample", mcp_servers="", arms=json.dumps([dict(name="candidate", mcp_servers=arms.ONTOLOGY_SERVER,
                                                                      mcp_tools=arms.ONTOLOGY_TOOLS)]))
    state = Obj(result_state=jobs.RunResultState.FAILED)
    history = {i: Obj(run_id=i, job_id=123, run_type=jobs.RunType.JOB_RUN, job_run_id=i, end_time=1000, state=state,
                      job_parameters=[Obj(name=k, value=v, default="") for k, v in params.items()],
                      tasks=[Obj(task_key="harbor", run_id=100+i, state=state)]) for i in (19, 24)}
    history[27] = Obj(job_id=321)
    output = {i+100: Obj(logs_truncated=False, logs=f"CAP_ONTOLOGY_ACCESS_V1 {DOMAIN} verified\n"
                         f"CAP_ONTOLOGY_LOOKUP_V1 job-{i} unverified\n", error="STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED",
                         error_trace=None) for i in (19, 24)}
    source = Obj(job_id=123, settings=Obj(name="cap-harbor-codex"), run_as_user_name="runner")
    wheel = Obj(parameters=["--volume", VOLUME, "--diagnose-lookup={{job.parameters.diagnose_lookup}}"])
    runner = Obj(job_id=321, settings=Obj(name="cap-known-answer", tasks=[Obj(task_key="known_answer_check", python_wheel_task=wheel)]))
    client = Obj(current_user=Obj(me=lambda: Obj(user_name="runner")), get_workspace_id=lambda: 50, files=Obj(),
                 jobs=Obj(get=lambda job_id: runner if job_id == 321 else source, get_run=lambda run_id: history[run_id],
                          get_run_output=lambda run_id: output[run_id]))
    gate = Mock(return_value=client)
    monkeypatch.setattr(diag.ontology_access, "job_workspace", gate)
    inspect = Mock(return_value={"trials": 3})
    monkeypatch.setattr(diag, "inspect_round", inspect)

    def invoke(*, override=None, corrupt=False, args=()):
        raw = json.dumps({**REQUEST, **(override or {})}).encode()
        sha = hashlib.sha256(raw).hexdigest()
        client.files.download = Mock(return_value=Obj(contents=io.BytesIO(raw + (b" " if corrupt else b""))))
        known_answer.main(["--code-dir", str(Path(diag.__file__).resolve().parents[1]), "--volume", VOLUME, "--suite", SUITE, "--suite-digest", DIGEST,
                           "--job-run-id", "27", "--dry-run=true", "--ontology-access", DOMAIN,
                           "--diagnose-lookup", sha, *args])
        client.files.download.assert_called_once_with(f"/Volumes/sample/cap_evals/study_config/lookup-diagnostics/{sha}.json")
        return sha

    yield Obj(invoke=invoke, history=history, output=output, job=source, gate=gate, inspect=inspect, client=client)
    known_answer._check_ontology_access.assert_not_called()
    known_answer.run_known_answer_check.assert_not_called()


def test_only_the_two_approved_candidate_rounds_are_read(authority, capsys):
    sha = authority.invoke()
    assert authority.gate.call_args.args == ("27", "cap-known-answer")
    assert authority.gate.call_args.kwargs["parameters"]["diagnose_lookup"] == sha
    assert [str(c.args[0]) for c in authority.inspect.call_args_list] == [f"{VOLUME}/job-{i}-candidate" for i in (19, 24)]
    assert all(c.args[2] == {"sample/case": "checksum"} for c in authority.inspect.call_args_list)
    assert capsys.readouterr() == ('CAP_LOOKUP_DIAGNOSTIC_V1 [{"trials": 3}, {"trials": 3}]\n', "")


def test_expired_changed_and_out_of_scope_requests_never_read_runs(authority):
    for change in (dict(workspace_id="51"), dict(runner_job_id="322"), dict(source_job_id="124"), dict(version=True),
                   dict(expires_at=150), dict(issued_at=151), dict(expires_at=5000), dict(runs=["19"]),
                   dict(runs=["19", "19"]), dict(runs=["19", "../24"]), dict(runs=["19", "24", "25"]),
                   dict(study_lock_digest="d"*64), dict(suite="envs/prod/suites/other.yaml"), dict(extra="private")):
        with pytest.raises(RuntimeError, match="LOOKUP_DIAGNOSTIC_UNAVAILABLE"):
            authority.invoke(override=change)
    with pytest.raises(RuntimeError):
        authority.invoke(corrupt=True)
    authority.inspect.assert_not_called()


def test_rejects_ambiguous_modes_before_runtime_access(authority):
    for args in (["--dry-run=false"], ["--check-id", "invalid"], ["--diagnose-lookup=untrusted"],
                 ["--suite", "envs/prod/suites/../../x.yaml"], ["--volume", "/tmp/other"], ["--ontology-access=tools"]):
        with pytest.raises(RuntimeError):
            authority.invoke(args=args)
    authority.gate.assert_not_called()


def test_both_source_jobs_must_validate_before_the_first_file_read(authority, monkeypatch):
    last = authority.history[24]
    params = {p.name: p for p in last.job_parameters}
    task = last.tasks[0]
    for obj, field, value in [
        (last, "job_id", 999), (last, "run_id", 19), (last, "end_time", None),
        (last, "state", Obj(result_state=jobs.RunResultState.SUCCESS)),
        (task, "state", Obj(result_state=jobs.RunResultState.SUCCESS)),
        (params["study_run_kind"], "value", "calibration"),
        (params["arms"], "value", '[{"name": "other"}]'),
        (params["model"], "value", "other"),
        (authority.job, "run_as_user_name", "different"), (authority.job.settings, "name", "unrelated"),
        (authority.output[124], "logs_truncated", True), (authority.output[124], "logs", authority.output[119].logs),
        (authority.output[124], "error", "unrelated"),
    ]:
        with monkeypatch.context() as patch, pytest.raises(RuntimeError):
            patch.setattr(obj, field, value)
            authority.invoke()
    authority.inspect.assert_not_called()


def test_storage_errors_are_not_exported(authority, capsys):
    authority.client.jobs.get_run_output = Mock(side_effect=ValueError("private-content"))
    with pytest.raises(RuntimeError) as error:
        authority.invoke()
    assert "private-content" not in "".join(traceback.format_exception(error.value))
    assert capsys.readouterr() == ("", "")
    authority.inspect.assert_not_called()
