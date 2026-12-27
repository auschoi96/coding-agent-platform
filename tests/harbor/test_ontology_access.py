"""Offline Job, trial identity and Sandbox contracts. No platform or harness calls."""

import hashlib
import io
import json
import logging
import shlex
import traceback
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs, sandbox as sb
from harbor.models.task.task import Task

import harbor_job
from cap_harbor import arms, databricks_sandbox, known_answer, native_probe, ontology_access as access, sandbox_check, sandbox_lifecycle
from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND
from conftest import HARBOR_DIR

HOST = "https://workspace.example.invalid"
EVAL = "00000000-0000-0000-0000-000000000001"
TRIAL = "00000000-0000-0000-0000-000000000002"
REFERENCE = "example.cap_secrets.cap_trial_oauth"
PRIVATE = "synthetic-private-diagnostic"
DIGEST = "a1" * 32
RUNNING = sb.SandboxState.SANDBOX_STATE_RUNNING
PENDING = sb.SandboxState.SANDBOX_STATE_PENDING
COMPLETE = sb.ExecuteCommandStatus.EXECUTE_COMMAND_STATUS_COMPLETED


def _markers(scope, status):
    return f"CAP_ONTOLOGY_ACCESS_V1 {scope} started\nCAP_ONTOLOGY_ACCESS_V1 {scope} {status}\n"


def _observed(api, name, state=RUNNING, spec=None):
    created = api.create_sandbox.call_args.kwargs["sandbox"]
    return sb.Sandbox(name=name, display_name=created.display_name,
                      status=sb.SandboxStatus(state=state), spec=spec or created.spec)


def _job(w, params, name="cap-known-answer"):
    known = name == "cap-known-answer"
    script = "evals/harbor/cap_harbor/known_answer.py" if known else "evals/harbor/harbor_job.py"
    wheel = jobs.PythonWheelTask(
        package_name="cap_kit_evals", entry_point="run",
        parameters=[script, "--trial-secret", REFERENCE, "--trial-client-id", TRIAL,
                    "--ontology-access={{job.parameters.ontology_access}}"],
    )
    w.jobs.get.return_value = jobs.Job(
        job_id=21, run_as_user_name=EVAL,
        settings=jobs.JobSettings(name=name, run_as=jobs.JobRunAs(service_principal_name=EVAL),
                                  tasks=[jobs.Task(task_key="known_answer_check" if known else "harbor", python_wheel_task=wheel)]),
    )
    w.jobs.get_run.return_value = jobs.Run(
        run_id=42, job_run_id=42, job_id=21, run_type=jobs.RunType.JOB_RUN,
        status=jobs.RunStatus(state=jobs.RunLifecycleStateV2State.RUNNING),
        job_parameters=[jobs.JobParameter(name=k, value=v or None, default="") for k, v in params.items()],
    )


@pytest.fixture
def env(monkeypatch, tmp_path):
    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    w = Mock(config=Mock(host=HOST + "/", auth_type="runtime"))
    w.current_user.me.return_value.user_name = EVAL
    w.secrets_uc.get_secret.return_value.effective_value = PRIVATE
    w.config.authenticate.return_value = {"Authorization": "Bearer " + PRIVATE}
    trial = Mock(config=SimpleNamespace(host=HOST, client_id=TRIAL, auth_type="oauth-m2m"))
    trial.current_user.me.return_value.user_name = TRIAL
    runtime = Mock(return_value=w)
    client = Mock(return_value=trial)
    monkeypatch.setattr(access, "WorkspaceClient", runtime)
    monkeypatch.setattr(access, "Config", SimpleNamespace)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", client)
    monkeypatch.setattr(harbor_job, "Config", SimpleNamespace)
    monkeypatch.setattr(harbor_job.subprocess, "run", lambda *a, **k: pytest.fail("launched a process"))
    api = trial.sandbox
    api.create_sandbox.side_effect = lambda sandbox, sandbox_id: sb.Sandbox(name="sandboxes/" + sandbox_id)
    api.get_sandbox.side_effect = lambda name: _observed(api, name)
    api.execute_command_sync.return_value = sb.ExecuteCommandSyncResponse(
        exit_code=0, stdout="verified\n", stderr="", status=COMPLETE,
    )
    known = Mock(return_value=SimpleNamespace(returncode=1, stderr=""))
    monkeypatch.setattr(known_answer, "_default_runner", known)
    return SimpleNamespace(w=w, runtime=runtime, trial=trial, client=client, api=api, known=known, volume=tmp_path / "volume")


def _known_args(env, scope="tools", *, run_id="42", **over):
    params = dict(suite="", dry_run="false", check_id="", suite_digest="", ontology_access=scope)
    params.update(over)
    _job(env.w, params)
    return [
        "--code-dir", str(HARBOR_DIR), "--volume", str(env.volume), "--trial-secret", REFERENCE,
        "--trial-client-id", TRIAL, "--job-run-id=" + run_id,
        *(f"--{k.replace('_', '-')}={v}" for k, v in params.items()),
    ]


@pytest.mark.parametrize("scope", ["tools", DIGEST])
def test_standalone_one_disposable_trial_no_artifacts(env, scope, monkeypatch, capsys):
    states = iter([PENDING, RUNNING, RUNNING])
    env.api.get_sandbox.side_effect = lambda name: _observed(env.api, name, next(states))
    monkeypatch.setattr(access, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    assert known_answer.main(_known_args(env, scope)) is None
    assert capsys.readouterr() == (_markers(scope, "verified"), "")
    env.runtime.assert_called_once_with(auth_type="runtime")
    env.w.jobs.get_run.assert_called_once_with(run_id=42)
    env.w.jobs.get.assert_called_once_with(job_id=21)
    env.w.secrets_uc.get_secret.assert_called_once_with(REFERENCE, include_value=True)
    env.w.config.authenticate.assert_not_called()
    env.w.sandbox.create_sandbox.assert_not_called()
    env.client.assert_called_once()
    cfg = env.client.call_args.kwargs["config"]
    assert (cfg.host, cfg.client_id, cfg.auth_type, cfg.client_secret) == (HOST, TRIAL, "oauth-m2m", PRIVATE)
    env.trial.current_user.me.assert_called_once()
    env.api.create_sandbox.assert_called_once()
    create = env.api.create_sandbox.call_args.kwargs
    spec = create["sandbox"].spec
    assert spec.environment is None and 0 < spec.compute.inactivity_timeout.seconds <= 600
    name = "sandboxes/" + create["sandbox_id"]
    assert create["sandbox"].display_name.startswith("ontology-access-")
    assert create["sandbox"].display_name != create["sandbox_id"]
    assert env.api.get_sandbox.call_args_list == [call(name)] * 3  # includes the ownership check just before delete
    env.api.execute_command_sync.assert_called_once()
    args, kwargs = env.api.execute_command_sync.call_args
    assert args == (name, "/bin/bash") and set(kwargs) == {"args", "execution_timeout"}
    assert 0 < kwargs["execution_timeout"].seconds <= 40
    flag, script = kwargs["args"]
    assert flag == "-c" and "set -o pipefail" in script and PRIVATE not in script and REFERENCE not in script
    assert script.count(SANDBOX_TOKEN_COMMAND) == 1
    assert shlex.split(script.split(SANDBOX_TOKEN_COMMAND + " | ", 1)[1]) == [
        "/usr/bin/python3", "-I", "-S", "-c", Path(native_probe.__file__).read_text(), "access",
        "workspace.example.invalid", "/ai-gateway/mcp-services/system.ai.genie_one_mcp",
        "ontology_get_asset_info,ontology_list_domains,ontology_search", scope,
    ]
    env.api.delete_sandbox.assert_called_once_with(name)
    env.known.assert_not_called()
    assert not env.volume.exists()


def test_probe_rejects_laptop_or_parent_client_even_if_called_directly(env, monkeypatch, capsys):
    with pytest.raises(RuntimeError, match=access.ACCESS_ERROR):
        access.require_access("tools", env.w)
    monkeypatch.delenv("DATABRICKS_RUNTIME_VERSION")
    with pytest.raises(RuntimeError, match=access.ACCESS_ERROR):
        access.require_access("tools", env.trial)
    assert capsys.readouterr() == (_markers("tools", "unavailable") * 2, "")
    env.w.sandbox.create_sandbox.assert_not_called()
    env.api.create_sandbox.assert_not_called()


def _journal(env, run=42):
    from cap_harbor.study_environment import CheckJournal
    from test_reader_access import Files

    if not isinstance(env.w.files, Files):
        env.w.files = Files()
    env.w.get_workspace_id.return_value = 9
    return CheckJournal(SimpleNamespace(workspace=env.w, catalog="kit", run=(21,run,50),
                                        binding={"study_suite_digest": DIGEST}), env.trial)


def test_pilot_environment_uses_one_owned_sandbox_for_managed_discovery_and_confirms_deletion(env):
    from cap_harbor import study_environment

    def observe(name):
        if env.api.delete_sandbox.called:
            raise NotFound()
        return _observed(env.api, name)

    env.api.get_sandbox.side_effect = observe
    deps = study_environment.Dependencies(services=("demo.tools.lookup","demo.tools.cost"))
    recheck = Mock()
    journal = _journal(env)
    assert study_environment._check(env.trial, deps, recheck, journal) == "verified"
    assert not env.w.files
    recheck.assert_called_once()
    env.api.create_sandbox.assert_called_once()
    env.api.delete_sandbox.assert_called_once()
    env.api.execute_command_sync.assert_called_once()
    script = env.api.execute_command_sync.call_args.kwargs["args"][1]
    assert PRIVATE not in script and script.count(SANDBOX_TOKEN_COMMAND) == 1
    assert shlex.split(script.split(SANDBOX_TOKEN_COMMAND + " | ", 1)[1])[-4:] == [
        "services","workspace.example.invalid","demo.tools.lookup","demo.tools.cost"]


def test_pilot_runtime_checks_default_and_exact_candidate_without_a_gateway_request(env):
    from cap_harbor import study_environment

    deleted = set()
    def observe(name):
        if name in deleted:
            raise NotFound()
        return _observed(env.api, name)

    env.api.get_sandbox.side_effect = observe
    env.api.delete_sandbox.side_effect = deleted.add
    image = "kit.cap_images.trial@sha256:" + "a" * 64
    deps = study_environment.Dependencies(image=image, package="orders==1.2.3")
    assert study_environment._check(env.trial, deps, lambda: None, _journal(env)) == "verified"
    assert not env.w.files
    assert len(deleted) == 2
    control, candidate = env.api.create_sandbox.call_args_list
    assert control.kwargs["sandbox"].spec.environment is None
    assert candidate.kwargs["sandbox"].spec.environment.image_uri == image
    for command, mode in zip(env.api.execute_command_sync.call_args_list, ("absent", "present"), strict=True):
        script = command.kwargs["args"][1]
        assert SANDBOX_TOKEN_COMMAND not in script and f"{mode} orders==1.2.3" in script
        assert (databricks_sandbox._IMAGE_ENV_FILE in script) == (mode == "present")
        assert script.startswith(databricks_sandbox._ROOT_RUNNER)


@pytest.mark.parametrize("mutate", ["none", "label", "live", "job", "workspace", "reader"])
def test_only_a_matching_ended_job_and_owned_check_can_be_recovered(env, mutate):
    first = _journal(env)
    lease = first.reserve()
    first_ids = dict(json.loads(env.w.files[first.path]))
    assert first_ids["id"].startswith("hcheck-42-") and PRIVATE not in str(first_ids)
    old = jobs.Run.from_dict({"job_id":21 if mutate!="job" else 88, "run_id":42, "end_time":990, "run_type":"JOB_RUN",
                              "state":{"life_cycle_state":"RUNNING" if mutate=="live" else "TERMINATED"},
                              "tasks":[{"task_key":"known_answer_check"}]})
    env.w.jobs.get_run.return_value = old
    if mutate in ("workspace","reader"):
        first_ids["trial" if mutate=="reader" else "workspace"] = "other"
        env.w.files[first.path] = json.dumps(first_ids,sort_keys=True,separators=(",",":")).encode()
    def observe(name):
        if env.api.delete_sandbox.called:
            raise NotFound()
        return sb.Sandbox(name=name,display_name=lease.label if mutate!="label" else "other")

    env.api.get_sandbox.side_effect=observe
    second = _journal(env,43)
    if mutate=="none":
        second.reconcile()
        env.api.delete_sandbox.assert_called_once_with(lease.name)
        assert not env.w.files
    else:
        with pytest.raises(RuntimeError):
            second.reconcile()
        env.api.delete_sandbox.assert_not_called()
        assert first.path in env.w.files


def test_definitive_creation_denial_retains_cause_without_a_cleanup_alarm(env):
    from cap_harbor import study_environment
    from databricks.sdk.errors import PermissionDenied
    env.api.create_sandbox.side_effect=PermissionDenied(PRIVATE)
    with pytest.raises(PermissionDenied):
        study_environment._check(env.trial, study_environment.Dependencies(services=("kit.tools.lookup",)),
                                 lambda:None, _journal(env))
    assert not env.w.files
    env.api.get_sandbox.assert_not_called()
    env.api.delete_sandbox.assert_not_called()


@pytest.mark.parametrize("recorded", [False, True])
def test_recovery_after_delete_needs_acknowledgment_and_fresh_absence(env, recorded):
    first = _journal(env)
    lease = first.reserve()
    env.w.jobs.get_run.return_value = jobs.Run.from_dict(
        {"job_id":21, "run_id":42, "end_time":99, "run_type":"JOB_RUN", "state":{"life_cycle_state":"TERMINATED"},
         "tasks":[{"task_key":"known_answer_check"}]})
    if recorded:
        lease.delete_accepted = True
        first.acknowledge(lease)
    env.api.get_sandbox.side_effect = NotFound()
    second = _journal(env, 44)
    if recorded:
        second.reconcile()
        assert not env.w.files
    else:
        with pytest.raises(ValueError):
            second.reconcile()
        assert first.path in env.w.files
    env.api.delete_sandbox.assert_not_called()


@pytest.mark.parametrize("scope", ["tool", "TOOLS", " tools", "tools\n", "domain name", "a" * 63, "F" * 64,
                                   "0" * 65, "a" * 64 + "\n", "a" * 63 + "g", "--help", "tools\nverified"])
def test_invalid_scope_never_forwarded_or_echoed(env, capsys, scope):
    with pytest.raises(ValueError) as failure:
        known_answer.main(_known_args(env, scope))
    assert scope not in str(failure.value)
    assert capsys.readouterr() == ("", "")
    env.runtime.assert_not_called()
    env.known.assert_not_called()


@pytest.mark.parametrize("over", [
    {"run_id": ""}, {"run_id": "0"}, {"run_id": "9\n"}, {"run_id": "job-42"}, {"run_id": "+42"},
    {"check_id": "job-42"}, {"suite_digest": DIGEST}, {"dry_run": "true"}, {"dry_run": "no"}, {"suite": " "},
    {"suite": "suites/not-present.yaml"}, {"suite": "suites/smoke.yaml", "check_id": "../bad"},
    {"suite": "suites/smoke.yaml", "suite_digest": "unknown"}, {"suite": "suites/smoke.yaml", "run_id": "", "check_id": "job-42"},
])
def test_malformed_check_cannot_start(env, over):
    with pytest.raises((ValueError, RuntimeError)):
        known_answer.main(_known_args(env, **over))
    env.runtime.assert_not_called()
    env.known.assert_not_called()


@pytest.mark.parametrize("case", [
    "laptop", "sdk", "identity", "user", "group", "wrong-sp", "missing-sp", "trial-as-eval", "wrong-run",
    "task-run", "submit", "no-job", "wrong-job", "wrong-name", "missing-state", "done", "legacy-done",
    "scope", "duplicate", "suite", "wrong-secret", "wrong-trial", "wrong-wheel", "wrong-script", "host", "profile",
])
def test_job_provenance_before_secret_read(env, monkeypatch, capsys, case):
    args = _known_args(env)
    w = env.w
    job = w.jobs.get.return_value
    run = w.jobs.get_run.return_value
    wheel = job.settings.tasks[0].python_wheel_task
    if case == "laptop":
        monkeypatch.delenv("DATABRICKS_RUNTIME_VERSION")
    elif case == "sdk":
        w.jobs.get_run.side_effect = RuntimeError(PRIVATE)
    elif case == "identity":
        w.current_user.me.return_value.user_name = "other"
    elif case == "user":
        job.settings.run_as = jobs.JobRunAs(user_name=EVAL)
    elif case == "group":
        job.settings.run_as = jobs.JobRunAs(group_name=EVAL)
    elif case == "wrong-sp":
        job.settings.run_as.service_principal_name = "other"
    elif case == "missing-sp":
        job.settings.run_as = job.run_as_user_name = None
    elif case == "trial-as-eval":
        job.settings.run_as.service_principal_name = job.run_as_user_name = w.current_user.me.return_value.user_name = TRIAL
    elif case == "wrong-run":
        run.run_id = 43
    elif case == "task-run":
        run.job_run_id = 43
    elif case == "submit":
        run.run_type = jobs.RunType.SUBMIT_RUN
    elif case == "no-job":
        run.job_id = None
    elif case == "wrong-job":
        job.job_id = 22
    elif case == "wrong-name":
        job.settings.name = "other"
    elif case == "missing-state":
        run.status = None
    elif case == "done":
        run.status.state = jobs.RunLifecycleStateV2State.TERMINATED
    elif case == "legacy-done":
        run.state = jobs.RunState(life_cycle_state=jobs.RunLifeCycleState.TERMINATED)
    elif case in {"scope", "suite"}:
        key = "ontology_access" if case == "scope" else "suite"
        next(p for p in run.job_parameters if p.name == key).value = PRIVATE
    elif case == "duplicate":
        run.job_parameters.append(run.job_parameters[0])
    elif case == "wrong-secret":
        wheel.parameters[2] = PRIVATE
    elif case == "wrong-trial":
        wheel.parameters[4] = PRIVATE
    elif case == "wrong-wheel":
        wheel.package_name = "foreign"
    elif case == "wrong-script":
        wheel.parameters[0] = "foreign.py"
    elif case == "host":
        w.config.host = "https://unsafe.invalid/path"
    elif case == "profile":
        w.config.auth_type = "pat"
    with pytest.raises(RuntimeError) as failure:
        known_answer.main(args)
    assert str(failure.value) == access.ACCESS_ERROR
    assert PRIVATE not in "".join(traceback.format_exception(failure.value))
    assert capsys.readouterr() == (_markers("tools", "unavailable"), "")
    if case == "laptop":
        env.runtime.assert_not_called()
    w.secrets_uc.get_secret.assert_not_called()
    env.client.assert_not_called()
    env.known.assert_not_called()


@pytest.mark.parametrize("case", ["empty", "secret-error", "auth-error", "wrong-identity", "wrong-host", "wrong-auth"])
def test_trial_identity_fails_closed_before_sandbox(env, case, capsys):
    if case == "empty":
        env.w.secrets_uc.get_secret.return_value.effective_value = ""
    elif case == "secret-error":
        env.w.secrets_uc.get_secret.side_effect = RuntimeError(PRIVATE)
    elif case == "auth-error":
        env.client.side_effect = RuntimeError(PRIVATE)
    elif case == "wrong-host":
        env.trial.config.host = "https://other.example.invalid"
    elif case == "wrong-auth":
        env.trial.config.auth_type = "pat"
    else:
        env.trial.current_user.me.return_value.user_name = PRIVATE
    with pytest.raises(RuntimeError) as failure:
        known_answer.main(_known_args(env))
    assert str(failure.value) == access.ACCESS_ERROR
    assert PRIVATE not in "".join(traceback.format_exception(failure.value))
    assert capsys.readouterr() == (_markers("tools", "unavailable"), "")
    env.api.create_sandbox.assert_not_called()
    env.known.assert_not_called()


@pytest.mark.parametrize("code,stdout,stderr,expected", [
    (1, "tools_unavailable\n", "", "tools_unavailable"),
    (1, "domain_not_visible\n", None, "domain_not_visible"),
    (1, "ambiguous_domain\n", "", "ambiguous_domain"),
    (1, "unavailable\n", "", "unavailable"),
    (1, "tools_unavailable", "", "unavailable"),
    (0, "domain_not_visible\n", "", "unavailable"),
    (1, "tools_unavailable\n", PRIVATE, "unavailable"),
    (1, "verified\n", "", "unavailable"),
    (0, "verified", "", "unavailable"),
    (0, "verified\n\n", "", "unavailable"),
    (0, "verified\n", " ", "unavailable"),
    (0, "verified\n" + PRIVATE, "", "unavailable"),
    (1, PRIVATE, "", "unavailable"),
    (None, "verified\n", "", "unavailable"),
    (False, "verified\n", "", "unavailable"),
    (2, "ambiguous_domain\n", "", "unavailable"),
])
def test_only_exact_markers_and_no_grader_on_failure(env, capsys, code, stdout, stderr, expected):
    env.api.execute_command_sync.return_value = sb.ExecuteCommandSyncResponse(
        exit_code=code, stdout=stdout, stderr=stderr, status=COMPLETE,
    )
    with pytest.raises(RuntimeError) as failure:
        known_answer.main(_known_args(env, DIGEST, suite="suites/smoke.yaml"))
    assert str(failure.value) == access.ACCESS_ERROR and failure.value.__context__ is None
    assert capsys.readouterr() == (_markers(DIGEST, expected), "")
    env.api.execute_command_sync.assert_called_once()
    env.api.delete_sandbox.assert_called_once()
    env.known.assert_not_called()
    assert not env.volume.exists()


@pytest.mark.parametrize("case", [
    "create", "collision", "poll", "foreign", "stopped", "timeout", "custom-image", "execute", "truncated",
    "timed-out", "delete",
])
def test_owned_cleanup_and_no_raw_exceptions(env, case, capsys, monkeypatch):
    api = env.api
    if case == "create":
        api.create_sandbox.side_effect = RuntimeError(PRIVATE)
        api.get_sandbox.side_effect = lambda name: sb.Sandbox(name=name, display_name="unrelated")
    elif case == "collision":
        api.create_sandbox.side_effect = lambda **kw: sb.Sandbox(name="sandboxes/another")
        api.get_sandbox.side_effect = lambda name: sb.Sandbox(name=name, display_name="unrelated")
    elif case == "poll":
        api.get_sandbox.side_effect = RuntimeError(PRIVATE)
    elif case == "foreign":
        api.get_sandbox.side_effect = lambda name: sb.Sandbox(name="sandboxes/another", status=sb.SandboxStatus(state=RUNNING))
    elif case == "stopped":
        api.get_sandbox.side_effect = lambda name: _observed(api, name, sb.SandboxState.SANDBOX_STATE_STOPPED)
    elif case == "timeout":
        monkeypatch.setattr(access, "time", SimpleNamespace(monotonic=Mock(side_effect=[0, 1, 1000]), sleep=Mock()))
        api.get_sandbox.side_effect = lambda name: _observed(api, name, PENDING)
    elif case == "custom-image":
        api.get_sandbox.side_effect = lambda name: _observed(
            api, name, spec=sb.SandboxSpec(environment=sb.EnvironmentSpec(image_uri=PRIVATE)),
        )
    elif case == "execute":
        api.execute_command_sync.side_effect = RuntimeError(PRIVATE)
    elif case == "truncated":
        api.execute_command_sync.return_value.truncated = True
    elif case == "timed-out":
        api.execute_command_sync.return_value.status = sb.ExecuteCommandStatus.EXECUTE_COMMAND_STATUS_TIMED_OUT
    elif case == "delete":
        api.delete_sandbox.side_effect = RuntimeError(PRIVATE)
    with pytest.raises(RuntimeError) as failure:
        known_answer.main(_known_args(env))
    assert str(failure.value) == access.ACCESS_ERROR and failure.value.__context__ is None
    assert capsys.readouterr() == (_markers("tools", "unavailable"), "")
    api.create_sandbox.assert_called_once()
    if case in {"create", "collision", "poll", "foreign"}:
        api.delete_sandbox.assert_not_called()
        api.stop_sandbox.assert_not_called()
    elif case == "delete":
        name = "sandboxes/" + api.create_sandbox.call_args.kwargs["sandbox_id"]
        assert api.delete_sandbox.call_args_list == [call(name)] * 2
        api.stop_sandbox.assert_called_once_with(name)
    else:
        api.delete_sandbox.assert_called_once_with("sandboxes/" + api.create_sandbox.call_args.kwargs["sandbox_id"])
    if case in {"execute", "truncated", "timed-out", "delete"}:
        api.execute_command_sync.assert_called_once()
    else:
        api.execute_command_sync.assert_not_called()
    env.known.assert_not_called()


@pytest.mark.parametrize("ours", [True, False])
def test_lost_create_response_reconciles_only_matching_identity_and_label(env, capsys, ours):
    env.api.create_sandbox.side_effect = TimeoutError(PRIVATE)
    def lookup(name):
        label = env.api.create_sandbox.call_args.kwargs["sandbox"].display_name
        return sb.Sandbox(name=name, display_name=label if ours else "another")
    env.api.get_sandbox.side_effect = lookup
    with pytest.raises(RuntimeError, match=access.ACCESS_ERROR):
        known_answer.main(_known_args(env))
    assert env.api.delete_sandbox.call_count == int(ours)
    env.api.create_sandbox.assert_called_once()
    env.api.execute_command_sync.assert_not_called()
    assert capsys.readouterr() == (_markers("tools", "unavailable"), "")


def test_normal_check_runs_after_cleanup_and_uses_only_parent_job_id(env, capsys):
    args = _known_args(env, suite="suites/smoke.yaml", check_id="job-777", suite_digest=DIGEST)
    # Legacy lifecycle field and the SDK's read-only run_as_user_name are sufficient.
    run = env.w.jobs.get_run.return_value
    run.status = None
    run.state = jobs.RunState(life_cycle_state=jobs.RunLifeCycleState.RUNNING)
    env.w.jobs.get.return_value.settings.run_as = None

    def grader(cmd, cwd):
        env.api.delete_sandbox.assert_called_once()
        assert not any(arg.startswith("--ontology-access") for arg in cmd)
        return SimpleNamespace(returncode=1, stderr="")

    env.known.side_effect = grader
    known_answer.main(args)
    assert env.known.call_count >= 2
    report = json.loads((env.volume / "_known_answer" / DIGEST / "report.json").read_text())
    assert report["check_id"] == "job-777" and report["job_run_id"] == 42 and "ontology_access" not in report
    env.w.jobs.get_run.assert_called_once_with(run_id=42)
    assert capsys.readouterr().out.startswith(_markers("tools", "verified"))


@pytest.mark.parametrize("scope,dry", [("tools", "true"), ("", "false"), (None, "false")])
def test_dry_or_unscoped_known_answer_keeps_the_existing_path(env, scope, dry, capsys):
    args = _known_args(env, scope or "", suite="suites/smoke.yaml", dry_run=dry)
    if scope is None:
        args.remove("--ontology-access=")
    known_answer.main(args)
    env.runtime.assert_not_called()
    assert env.known.called == (dry == "false")
    assert "CAP_ONTOLOGY_ACCESS" not in capsys.readouterr().out


def _harbor_args(env, kind, *, agent="codex", scope=DIGEST, candidates=None):
    if candidates is None:
        candidates = ([{"name": "aa-null"}, {"name": "known-bad"}] if kind == "calibration" else
                      [{"name": "candidate", "mcp_servers": arms.ONTOLOGY_SERVER, "mcp_tools": arms.ONTOLOGY_TOOLS}])
    params = dict(ontology_access=scope, study_id="demo" if kind else "", study_run_kind=kind, arms=json.dumps(candidates))
    _job(env.w, params, "cap-harbor-codex" if agent == "codex" else "cap-harbor-regression")
    args = [
        "--code-dir", str(HARBOR_DIR), "--volume", str(env.volume), "--trial-secret", REFERENCE,
        "--trial-client-id", TRIAL, "--run-id", "job-42", "--suite", "suites/smoke.yaml", "--agent", agent,
        "--policy-tier", "synthetic", "--model", "test/model", "--variant", "study:explicit-components",
        *(f"--{k.replace('_', '-')}={v}" for k, v in params.items()),
    ]
    if kind:
        checksum = Task(HARBOR_DIR / "tasks/cap-fix-median").checksum
        args.extend(["--study-revision=1", "--value-card-digest=" + "1" * 64, "--study-lock-digest=" + "2" * 64,
                     "--study-suite-digest=" + hashlib.sha256(checksum.encode()).hexdigest()])
    if agent == "codex":
        args.append("--codex-model-catalog=synthetic")
    else:
        args.extend(["--developer-settings=synthetic", "--policy-tier-kwarg=permission_mode=dontAsk",
                     "--policy-tier-kwarg=allowed_tools=Bash,Read"])
    return args


@pytest.mark.parametrize("kind,candidates,scope", [
    ("", [{"name": "other"}], "tools"),
    ("measurement", [{"name": "other", "mcp_servers": arms.ONTOLOGY_SERVER}], "tools"),
    ("calibration", [{"name": "aa-null"}], "tools"),
    ("calibration", None, "domain name"),
    ("measurement", None, "F" * 64),
])
def test_invalid_or_unbound_harbor_scope_refused_before_workspace(env, kind, candidates, scope, capsys):
    with pytest.raises(SystemExit):
        harbor_job.main(_harbor_args(env, kind, candidates=candidates, scope=scope))
    assert scope not in capsys.readouterr().err
    env.runtime.assert_not_called()
    env.client.assert_not_called()


@pytest.mark.parametrize("agent", ["claude-code", "codex"])
@pytest.mark.parametrize("kind", ["measurement", "calibration"])
@pytest.mark.parametrize("success", [False, True])
def test_harbor_uses_existing_verified_trial_once_before_paid_work(env, monkeypatch, capsys, agent, kind, success):
    from cap_harbor import native_study

    args = _harbor_args(env, kind, agent=agent)
    args += ["--results-table=kit.cap_evals.harbor_trials"]
    verify = Mock(return_value={})
    monkeypatch.setattr(native_study, "sealed_lookups", verify)
    # The optional Dockerfile parser is unrelated to the preflight. Keep the
    # shipped study, native arm and suite checksum validation on the real path.
    replay = SimpleNamespace(base_image="ubuntu:24.04", env={}, entrypoint=None, user=None, steps=[])
    monkeypatch.setattr(databricks_sandbox, "plan_from_dockerfile", lambda path: replay)
    routes = Mock(return_value={})
    monkeypatch.setattr(harbor_job, "resolve_configured_routing", routes)
    monkeypatch.setattr(harbor_job, "Path", lambda p: env.volume if str(p) == "/tmp/harbor-jobs" else Path(p))
    if not success:
        env.api.execute_command_sync.return_value.stdout = PRIVATE

    class EndPreflight(Exception):
        pass

    continuation = Mock(side_effect=EndPreflight)
    monkeypatch.setattr(harbor_job, "preflight_mcp_cassettes", continuation)
    with pytest.raises(EndPreflight if success else RuntimeError) as failure:
        harbor_job.main(args)
    if not success:
        assert str(failure.value) == access.ACCESS_ERROR
        env.w.config.authenticate.assert_not_called()
        routes.assert_not_called()
    assert continuation.call_count == int(success)
    if success and kind == "measurement":
        verify.assert_called_once()
        table, labels, suite, targets = verify.call_args.args
        assert table == "kit.cap_evals.harbor_trials" and labels["study_id"] == "demo"
        assert suite == "suites/smoke.yaml" and not targets
    else:
        verify.assert_not_called()
    assert capsys.readouterr() == (_markers(DIGEST, "verified" if success else "unavailable"), "")
    env.w.secrets_uc.get_secret.assert_called_once_with(REFERENCE, include_value=True)
    env.client.assert_called_once()
    env.trial.current_user.me.assert_called_once()
    env.api.create_sandbox.assert_called_once()
    env.api.execute_command_sync.assert_called_once()
    env.api.delete_sandbox.assert_called_once()
    assert not env.volume.exists()


@pytest.mark.parametrize("scope_arg", [None, "--ontology-access="])
def test_unscoped_harbor_keeps_legacy_client_and_skips_probe(env, monkeypatch, scope_arg):
    args = _harbor_args(env, "calibration", scope="")
    if scope_arg is None:
        args.remove("--ontology-access=")
    monkeypatch.delenv("DATABRICKS_RUNTIME_VERSION")
    env.client.side_effect = [env.w, env.trial]
    monkeypatch.setattr(harbor_job, "resolve_configured_routing", lambda *a: {})
    monkeypatch.setattr(harbor_job, "Path", lambda p: env.volume if str(p) == "/tmp/harbor-jobs" else Path(p))
    monkeypatch.setattr(harbor_job, "preflight_mcp_cassettes", Mock(side_effect=StopIteration))
    with pytest.raises(StopIteration):
        harbor_job.main(args)
    assert env.client.call_args_list[0] == call() and env.client.call_count == 2
    env.runtime.assert_not_called()
    env.trial.current_user.me.assert_called_once()
    env.api.create_sandbox.assert_not_called()


@pytest.fixture
def cleanup(env, monkeypatch):
    volume = "/Volumes/sample/cap_evals/harbor_runs"
    env.volume = Path(volume)
    args = _known_args(env, "", sandbox_check="cleanup-v1", diagnose_lookup="")
    w, api = env.w, env.api
    run = w.jobs.get_run.return_value
    run.trigger = jobs.TriggerType.ONE_TIME
    run.tasks = [jobs.RunTask(task_key="known_answer_check", run_id=43, status=run.status, attempt_number=0)]
    task = w.jobs.get.return_value.settings.tasks[0]
    task.max_retries = 0
    task.disable_auto_optimization = True
    task.python_wheel_task.parameters += [
        "--volume", volume, "--sandbox-check={{job.parameters.sandbox_check}}", "--job-run-id={{job.run_id}}",
    ]
    w.get_workspace_id.return_value = 50
    permit = dict(purpose="cleanup-v1", workspace_id="50", job_id="21", run_id="42", issued_at=100, expires_at=200)
    w.files.download.side_effect = lambda _: SimpleNamespace(contents=io.BytesIO(json.dumps(permit).encode()))
    monkeypatch.setattr(sandbox_check, "time", SimpleNamespace(time=lambda: 125, sleep=Mock(), monotonic=lambda: 0))
    monkeypatch.setattr(known_answer, "run_known_answer_check", Mock(side_effect=AssertionError))
    api.list_sandboxes.return_value = [
        sb.Sandbox(name=PRIVATE, status=sb.SandboxStatus(state=RUNNING)),
        sb.Sandbox(name="stopped", status=sb.SandboxStatus(state=sb.SandboxState.SANDBOX_STATE_STOPPED)),
        sb.Sandbox(name="unknown"),
    ]

    def get(name):
        if api.delete_sandbox.called and api.get_sandbox.call_count >= 4:
            raise NotFound(PRIVATE)
        return _observed(api, name)

    api.get_sandbox.side_effect = get
    return SimpleNamespace(args=args, permit=permit, task=task, run=run)


@pytest.mark.parametrize("retries", [None, 0])
def test_one_permitted_sandbox_no_commands_or_grading(env, cleanup, capsys, retries):
    cleanup.task.max_retries = retries
    known_answer.main(cleanup.args)
    out, err = capsys.readouterr()
    counts = dict(running=1, stopped=1, other=1, pending=0, stopping=0)
    assert err == "" and out.startswith("CAP_SANDBOX_CHECK_V1 ")
    assert json.loads(out.split(" ", 1)[1]) == dict(before=counts, after=counts, removed=1, idle_minutes=15)
    env.w.files.download.assert_called_once_with("/Volumes/sample/cap_evals/study_config/sandbox-cleanup-42.json")
    api = env.api
    assert api.list_sandboxes.call_count == 2
    api.create_sandbox.assert_called_once()
    name = "sandboxes/" + api.create_sandbox.call_args.kwargs["sandbox_id"]
    api.delete_sandbox.assert_called_once_with(name)
    assert api.get_sandbox.call_args_list == [call(name)] * 4
    api.execute_command_sync.assert_not_called()
    api.stop_sandbox.assert_not_called()
    env.w.sandbox.create_sandbox.assert_not_called()
    known_answer.run_known_answer_check.assert_not_called()


def test_unknown_scope_or_invalid_approval_cannot_read_trial_secret(env, cleanup, capsys, monkeypatch):
    for change in (dict(job_id="45"), dict(run_id="43"), dict(workspace_id="49"), dict(issued_at=130),
                   dict(expires_at=125), dict(expires_at=1001), dict(issued_at=True), dict(extra=PRIVATE)):
        with monkeypatch.context() as patch:
            for k, v in change.items():
                patch.setitem(cleanup.permit, k, v)
            with pytest.raises(RuntimeError, match="UNAVAILABLE: permit"):
                known_answer.main(cleanup.args)
    for override in ("--dry-run=true", "--suite=test", "--check-id=job-1", "--ontology-access=tools",
                     "--diagnose-lookup=" + DIGEST, "--sandbox-check=unknown", "--code-dir=/tmp",
                     "--job-run-id=21", "--trial-client-id=another"):
        with pytest.raises(RuntimeError, match="UNAVAILABLE: job_binding"):
            known_answer.main([*cleanup.args, override])
    for obj, key, value in ((cleanup.task, "max_retries", 1), (cleanup.run, "trigger", jobs.TriggerType.RETRY),
                            (cleanup.task, "disable_auto_optimization", False),
                            (cleanup.run.tasks[0], "attempt_number", 1),
                            (cleanup.run, "repair_history", [jobs.RepairHistoryItem(type=jobs.RepairHistoryItemType.REPAIR)]),
                            (cleanup.run, "run_type", jobs.RunType.SUBMIT_RUN), (cleanup.run, "job_parameters", []),
                            (cleanup.task.python_wheel_task, "parameters", [])):
        with monkeypatch.context() as patch:
            patch.setattr(obj, key, value)
            with pytest.raises(RuntimeError, match="UNAVAILABLE"):
                known_answer.main(cleanup.args)
    env.w.files.download.side_effect = NotFound(PRIVATE)
    with pytest.raises(RuntimeError, match="UNAVAILABLE: permit") as failed:
        known_answer.main(cleanup.args)
    assert PRIVATE not in "".join(traceback.format_exception(failed.value))
    env.w.secrets_uc.get_secret.assert_not_called()
    env.api.list_sandboxes.assert_not_called()
    env.api.create_sandbox.assert_not_called()
    known_answer.run_known_answer_check.assert_not_called()
    assert capsys.readouterr() == ("", "")


def test_external_disappearance_is_not_proof_of_teardown(env, cleanup, capsys):
    def vanish(name):
        if env.api.get_sandbox.call_count == 1:
            return _observed(env.api, name)
        raise NotFound(PRIVATE)

    env.api.get_sandbox.side_effect = vanish
    with pytest.raises(RuntimeError, match="UNAVAILABLE: teardown"):
        known_answer.main(cleanup.args)
    env.api.delete_sandbox.assert_not_called()
    assert capsys.readouterr() == ("", "")


def test_inconclusive_cleanup_never_reports_success(env, cleanup, capsys):
    env.api.get_sandbox.side_effect = lambda name: _observed(env.api, name)
    with pytest.raises(RuntimeError, match="UNAVAILABLE: teardown"):
        known_answer.main(cleanup.args)
    env.api.delete_sandbox.assert_called_once()
    env.api.create_sandbox.assert_called_once()
    assert env.api.get_sandbox.call_count == 62
    assert capsys.readouterr() == ("", "")


def test_cleanup_rechecks_expiry_after_inventory(env, cleanup, monkeypatch):
    monkeypatch.setattr(sandbox_check.time, "time", lambda: 200 if env.api.list_sandboxes.called else 125)
    with pytest.raises(RuntimeError, match="UNAVAILABLE: teardown"):
        known_answer.main(cleanup.args)
    env.api.list_sandboxes.assert_called_once()
    env.api.create_sandbox.assert_not_called()


def test_cleanup_rechecks_cancelled_task_and_suppresses_earlier_log_handlers(env, cleanup, caplog, capsys):
    def inventory(**kwargs):
        logging.getLogger("databricks.sdk").critical(PRIVATE)
        cleanup.run.tasks[0].status = jobs.RunStatus(state=jobs.RunLifecycleStateV2State.TERMINATED)
        return []

    previous = logging.root.manager.disable
    env.api.list_sandboxes.side_effect = inventory
    with pytest.raises(RuntimeError, match="UNAVAILABLE: teardown"):
        known_answer.main(cleanup.args)
    assert previous == logging.root.manager.disable and PRIVATE not in caplog.text
    assert capsys.readouterr() == ("", "")
    env.api.create_sandbox.assert_not_called()


def test_cleanup_wrong_trial_identity_never_lists_sandboxes(env, cleanup, capsys):
    env.trial.current_user.me.return_value.user_name = PRIVATE
    with pytest.raises(RuntimeError, match="UNAVAILABLE: trial_identity") as failed:
        known_answer.main(cleanup.args)
    assert PRIVATE not in "".join(traceback.format_exception(failed.value))
    assert capsys.readouterr() == ("", "")
    env.api.list_sandboxes.assert_not_called()
    env.api.create_sandbox.assert_not_called()


@pytest.fixture
def readers(env, cleanup, monkeypatch):
    # Same deployed Job and protected permit location as cleanup-v1.
    from cap_harbor import reader_smoke

    monkeypatch.setattr(reader_smoke, "WorkspaceClient", env.client)
    monkeypatch.setattr(reader_smoke, "Config", SimpleNamespace)
    volume = "/Volumes/example/cap_evals/harbor_runs"
    cleanup.args[cleanup.args.index(str(env.volume))] = volume
    wheel = cleanup.task.python_wheel_task.parameters
    wheel[wheel.index(str(env.volume))] = volume
    cleanup.args[cleanup.args.index("--sandbox-check=cleanup-v1")] = "--sandbox-check=readers-v1"
    for args in (cleanup.args, wheel):
        args.extend(["--image-schema", "example.cap_images"])
    next(p for p in cleanup.run.job_parameters if p.name == "sandbox_check").value = "readers-v1"
    cleanup.permit["purpose"] = "readers-v1"
    return cleanup


@pytest.mark.parametrize("case", [
    "wrong-purpose", "expired", "other-run", "unknown-param", "retry", "repair", "stopped", "wrong-mode",
    "--suite=suites/smoke.yaml", "--suite-digest=" + DIGEST, "--check-id=job-1", "--ontology-access=tools",
    "--dry-run=true", "--diagnose-lookup=" + DIGEST, "--model=other", "--image-schema=other.cap_images",
    "--volume=/Volumes/other/cap_evals/harbor_runs", "--volume=/Volumes/../cap_evals/harbor_runs",
])
def test_reader_smoke_refuses_before_trial_or_warehouse_access(env, readers, capsys, case):
    args = readers.args
    if case == "wrong-purpose":
        readers.permit["purpose"] = "cleanup-v1"
    elif case == "expired":
        readers.permit["expires_at"] = 125
    elif case == "other-run":
        readers.permit["run_id"] = "43"
    elif case == "unknown-param":
        readers.run.job_parameters.append(jobs.JobParameter(name="unexpected", value=PRIVATE))
    elif case == "retry":
        readers.run.tasks[0].attempt_number = 1
    elif case == "repair":
        readers.run.repair_history = [jobs.RepairHistoryItem(type=jobs.RepairHistoryItemType.REPAIR)]
    elif case == "stopped":
        readers.run.status.state = jobs.RunLifecycleStateV2State.TERMINATED
    elif case == "wrong-mode":
        next(p for p in readers.run.job_parameters if p.name == "sandbox_check").value = "cleanup-v1"
    else:
        args.append(case)
    with pytest.raises(RuntimeError, match="SANDBOX_CHECK_UNAVAILABLE: (job_binding|permit)") as failure:
        known_answer.main(args)
    assert failure.value.__context__ is None
    out, err = capsys.readouterr()
    assert err == "" and PRIVATE not in out and out.startswith("CAP_READER_SMOKE_V1 ")
    assert json.loads(out.split(" ", 1)[1])["status"] == "failed"
    env.w.secrets_uc.get_secret.assert_not_called()
    env.w.warehouses.list.assert_not_called()
    env.api.create_sandbox.assert_not_called()
    known_answer.run_known_answer_check.assert_not_called()
