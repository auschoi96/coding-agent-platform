"""cap_harbor.results.trial_rows (one harbor_trials row per trial, from Harbor's own TrialResult model) and harbor_job's to_rerun and scrub,
on a synthetic run directory: <run>/<job>/<trial>/result.json, plus <run>/excluded/<trial>/ for a replaced attempt."""

import argparse
import hashlib
import json
import sys
import threading
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import harbor_job
import pytest
from cap_harbor import results
from cap_harbor.results import failure_category, init_model, model_mismatches, trial_rows
from harbor.models.trial.error_policy import ERROR_POLICIES
from harbor.models.agent.context import AgentContext
from harbor.models.task.id import LocalTaskId
from harbor.models.trial.config import AgentConfig, TaskConfig, TrialConfig
from harbor.models.trial.result import AgentInfo, ExceptionInfo, ModelInfo, TimingInfo, TrialResult
from harbor.models.verifier.result import VerifierResult

T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
CODEX_CONFIG = json.dumps({"mcp_servers": {"sql": {"url": "https://example.com/mcp"}}})


def result(trial, task, checksum, reward=None, exc=None, message="boom", harness="codex"):
    return TrialResult(
        task_name=task, trial_name=trial, trial_uri=f"file:///runs/{trial}", task_id=LocalTaskId(path=f"/tasks/{task}"),
        task_checksum=checksum,
        config=TrialConfig(task=TaskConfig(path=f"/tasks/{task}"),
                           agent=AgentConfig(name=harness, kwargs={"reasoning_effort": "medium", "config": CODEX_CONFIG})),
        agent_info=AgentInfo(name=harness, version="0.0.1", model_info=ModelInfo(name="cat.cap_gateway.coding_codex")),
        agent_result=AgentContext(n_input_tokens=1000, n_cache_tokens=600, n_output_tokens=50),
        verifier_result=VerifierResult(rewards={"reward": reward}) if reward is not None else None,
        exception_info=ExceptionInfo(exception_type=exc, exception_message=message, exception_traceback="", occurred_at=T0) if exc else None,
        started_at=T0, finished_at=T0 + timedelta(minutes=5),
        agent_execution=TimingInfo(started_at=T0 + timedelta(seconds=30), finished_at=T0 + timedelta(seconds=150)))


def write(path, res):
    path.mkdir(parents=True)
    (path / "result.json").write_text(res.model_dump_json())


def run_dir(tmp_path):
    run, job = tmp_path / "job-1", tmp_path / "job-1" / "2026-01-01__00-00-00"
    write(job / "a__1", result("a__1", "task-a", "c-a", reward=1.0))
    write(job / "b__1", result("b__1", "task-b", "c-b", reward=0.0, exc="AgentTimeoutError"))
    write(job / "b__2", result("b__2", "task-b", "c-b", exc="RewardFileNotFoundError"))
    write(job / "a__2", result("a__2", "task-a", "c-a", reward=1.0))
    write(run / "excluded" / "a__2", result("a__2", "task-a", "c-a", exc="SandboxBuildFailedError", message="x" * 5000))
    (job / "lock.json").write_text(json.dumps({"harbor": {"version": "0.26.0", "git_commit_hash": "3cb62739"},
                                               "trials": [{"skills": [{"name": "release-notes", "digest": "d1"}]}, {"skills": []}]}))
    return run, job


def test_saved_trial_reads_are_isolated_ordered_and_reused_once_per_row(tmp_path, monkeypatch):
    run, _ = run_dir(tmp_path)
    paths = sorted(run.glob("*/*/result.json"))
    trajectories = []
    for i, path in enumerate(paths):
        trajectory = path.parent / "agent" / "trajectory.json"
        trajectory.parent.mkdir()
        trajectory.write_text(json.dumps({
            "agent": {"name": "command"},
            "session_id": f"synthetic-{i}",
            "steps": [{"source": "agent", "tool_calls": [{"tool_call_id": "one", "function_name": f"tool_{i}"}]}],
        }))
        trajectories.append(trajectory)

    # Force concurrent completion in a different order from the sorted result paths.
    held = threading.Event()
    first_group = threading.Barrier(3, timeout=6)
    opened = Counter()
    lock = threading.Lock()
    read_text = Path.read_text

    def instrumented(path, *args, **kwargs):
        if path in trajectories or path in paths:
            with lock:
                opened[path] += 1
        if path in paths[:3]:
            first_group.wait()
            if path == paths[0]:
                assert held.wait(6)
        if path == paths[-1]:
            held.set()
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", instrumented)
    rows = trial_rows(run, "job-1", "suites/x.yaml", "abc123", "pd")
    assert opened == Counter(paths + trajectories)
    assert len({r["recorded_at"] for r in rows}) == 1
    assert [r["trial_id"] for r in rows] == [json.loads(read_text(p))["id"] for p in paths]
    assert [r["session_ids"] for r in rows] == [[f"synthetic-{i}"] for i in range(len(paths))]
    assert all(f"tool_{i}" in row["labels"]["tools_used"] for i, row in enumerate(rows))

    monkeypatch.setattr(Path, "read_text", read_text)
    monkeypatch.setattr(results, "read_trial_files", lambda items, fn: list(map(fn, items)))
    serial = trial_rows(run, "job-1", "suites/x.yaml", "abc123", "pd")
    assert rows == [dict(r, recorded_at=rows[0]["recorded_at"]) for r in serial]
    # Never retain another scan's metadata, even if the supplied directory is the same.
    trajectories[0].write_text('{"agent":{"name":"command"},"session_id":"new","steps":[]}')
    assert trial_rows(run, "job-1", None, None, None)[0]["session_ids"] == ["new"]


def test_saved_trial_read_does_not_publish_a_partial_batch_on_bad_input(tmp_path):
    run, job = run_dir(tmp_path)
    (job / "a__2" / "result.json").write_text("invalid")
    with pytest.raises(ValueError):
        trial_rows(run, "job-1", None, None, None)


def test_trial_rows(tmp_path):
    run, _ = run_dir(tmp_path)
    rows = trial_rows(run, "job-1", "suites/x.yaml", "abc123", "pd", variant="skill:release-notes@v2")
    assert len(rows) == 5
    assert {r["suite_digest"] for r in rows} == {hashlib.sha256(b"c-a\nc-b").hexdigest()}
    by = {(r["trial_name"], r["exception_type"]): r for r in rows}

    ok = by[("a__1", None)]
    assert (ok["reward"], ok["reward_valid"], ok["failure_cause"], ok["retryable"]) == (1.0, True, None, None)
    assert (ok["harness"], ok["harness_version"], ok["model"], ok["reasoning_effort"]) == ("codex", "0.0.1", "cat.cap_gateway.coding_codex",
                                                                                          "medium")
    assert (ok["input_tokens"], ok["cache_tokens"], ok["output_tokens"], ok["agent_sec"]) == (1000, 600, 50, 120.0)
    assert ok["skills"] == ["release-notes@d1"] and ok["mcp_servers"] == ["sql=https://example.com/mcp"]
    assert (ok["variant"], ok["kit_commit"], ok["policy_digest"], ok["run_id"]) == ("skill:release-notes@v2", "abc123", "pd", "job-1")
    assert ok["tool_calls"] is None  # no trajectory
    assert ok["labels"] == {"harbor_version": "0.26.0", "harbor_commit": "3cb62739"}

    # A timeout is the agent's failure: graded and valid, not re-run.
    timeout = by[("b__1", "AgentTimeoutError")]
    assert (timeout["reward"], timeout["reward_valid"], timeout["failure_cause"], timeout["retryable"]) == (0.0, True, "agent", False)
    # A verifier that wrote no reward: no reward, not valid, not re-run.
    lost = by[("b__2", "RewardFileNotFoundError")]
    assert (lost["reward"], lost["reward_valid"], lost["failure_cause"], lost["retryable"]) == (None, False, "verifier", False)
    # The replaced attempt under excluded/ is recorded too, as an infra failure, with its message cut.
    sandbox = by[("a__2", "SandboxBuildFailedError")]
    assert (sandbox["reward_valid"], sandbox["failure_cause"], sandbox["retryable"]) == (False, "infra", True)
    assert len(sandbox["exception_message"]) == 2000


def test_harbor_grades_a_crashed_or_timed_out_agent(tmp_path):
    """Harbor v0.26.0's defaults, which the kit relies on instead of a suite's override_error_policy: a non-zero agent exit and a timeout
    are the agent's failures, graded and valid, not re-run. A change in a Harbor upgrade fails here, not in the gate."""
    for name in ("NonZeroAgentExitCodeError", "AgentTimeoutError"):
        policy = ERROR_POLICIES[name]
        assert (policy.should_retry, policy.should_grade, policy.has_valid_reward) == (False, True, True)
    run = tmp_path / "job-1"
    write(run / "j" / "x__1", result("x__1", "task-x", "c-x", reward=0.0, exc="NonZeroAgentExitCodeError"))
    [row] = trial_rows(run, "job-1", None, None, None)
    assert (row["reward"], row["reward_valid"], row["failure_cause"], row["retryable"]) == (0.0, True, "agent", False)
    assert harbor_job.to_rerun(run / "j") == []


@pytest.mark.parametrize("agent,score,extra,valid", [
    ("nop", 0, {"required_failures": 1, "missing_observation.source": 1}, True),
    ("nop", 0, {"missing_observation.source": 1}, False),
    ("nop", 0, {"studio_incomplete": 1}, False),
    ("nop", 0, {"required_failures": 1, "studio_incomplete": 1}, False),
    ("nop", 0, {"required_failures": 0}, False),
    ("nop", 0, {"required_failures": 1, "missing_observation.source": 1, "metric.source": 0}, False),
    ("oracle", 1, {"required_failures": 0, "metric.source": 1}, True),
    ("oracle", 1, {"required_failures": 0, "missing_observation.source": 1}, False),
    ("oracle", 1, {"required_failures": 0, "metric.source": 0}, False),
    ("codex", 1, {"required_failures": 0, "missing_observation.source": 1}, True),
    ("codex", 0, {"studio_incomplete": 1}, False),
    ("claude-code", 0, {"studio_incomplete": 1, "integrity": 0}, True),
    ("claude-code", 0, {"required_failures": 1}, True),
    ("codex", 1, {"studio_incomplete": 1, "required_failures": 0}, True),
    ("codex", 0, {"studio_incomplete": 1, "required_failures": 1}, True),
    ("nop", 0, {}, True),
    ("oracle", 1, {}, True),
])
def test_incomplete_studio_controls_are_ineligible_for_reuse(tmp_path, agent, score, extra, valid):
    import gate

    trial = result("control__1", "test", "checksum", reward=score, harness=agent)
    trial.verifier_result.rewards.update({"metric.required": score, "integrity": 1, **extra})
    write(tmp_path / "job/control__1", trial)
    [row] = trial_rows(tmp_path, "run", None, None, None)
    assert row["reward_valid"] is valid
    assert gate.is_counted_trial(SimpleNamespace(**row)) is valid
    assert row["reward"] == score
    assert row["failure_cause"] == (None if valid else "verifier")


@pytest.mark.parametrize("exc", [None, "AgentTimeoutError", "VerifierTimeoutError", "NonZeroAgentExitCodeError"])
def test_broken_required_grader_cannot_supply_a_business_metric_or_override_timeouts(tmp_path, exc):
    import gate

    trial = result("balance__1", "test", "checksum", reward=0, harness="codex", exc=exc)
    trial.verifier_result.rewards.update({"integrity": 1, "studio_incomplete": 1, "metric.lineage": 1})
    write(tmp_path / "job/balance__1", trial)
    [row] = trial_rows(tmp_path, "run", None, None, None)
    assert not row["reward_valid"]
    assert "metric.balance" not in row["rewards"]
    assert gate.is_counted_trial(SimpleNamespace(**row)) is (exc is not None)


def test_a_trial_without_a_reward_is_not_valid_even_without_an_exception(tmp_path):
    run = tmp_path / "job-1"
    write(run / "j" / "x__1", result("x__1", "task-x", "c-x"))
    [row] = trial_rows(run, "job-1", None, None, None)
    assert (row["reward"], row["reward_valid"], row["failure_cause"], row["labels"]) == (None, False, None, None)


# Every exception type Harbor v0.26.0 lists, by the kit's category.
CATEGORIES = {
    "infra": ["EnvironmentStartTimeoutError", "SandboxBuildFailedError", "AgentSetupTimeoutError", "HealthcheckError",
              "SandboxLikelyOutOfMemoryError", "MemoryLimitExceededError", "SSHAccessError", "GKEExecStreamClosedError",
              "GKEPodNotFoundError", "RuntimeRequestError", "AddTestsDirError", "DownloadVerifierDirError"],
    "provider": ["ApiError", "ApiRateLimitError", "ApiInternalServerError", "ApiOverloadedError", "ApiConnectionClosedError",
                 "ApiResponseStalledError", "UnknownApiError", "NetworkConnectionError", "ApiConnectionError", "ApiUsageLimitError",
                 "RateLimitError", "InternalServerError", "ServiceUnavailableError", "APIConnectionError", "APIError", "Timeout",
                 "UnsupportedModelParametersError", "BadRequestError", "UnprocessableEntityError", "UnsupportedParamsError",
                 "APIResponseValidationError", "BudgetExceededError"],
    "verifier": ["VerifierTimeoutError", "RewardFileNotFoundError", "RewardFileEmptyError", "VerifierOutputParseError"],
    "config": ["AgentAuthenticationError", "ModelNotFoundError", "ApiProviderResourceNotFoundError", "AuthenticationError",
               "PermissionDeniedError", "NotFoundError", "ServiceOperationsUnsupportedError", "VercelScopeError", "DspyImportError",
               "MissingExtraError", "RegradeError"],
    "cancelled": ["CancelledError"],
    "agent": ["NonZeroAgentExitCodeError", "AgentTimeoutError", "ContextWindowExceededError", "OutputTokenExceededError",
              "ContextLengthExceededError", "OutputLengthExceededError", "AgentSafetyRefusalError", "ContentPolicyViolationError"],
}


@pytest.mark.parametrize("category,name", [(c, n) for c, names in CATEGORIES.items() for n in names])
def test_failure_category_of_every_listed_exception(category, name):
    assert failure_category(name) == category


def test_the_category_table_covers_harbors_list():
    # A name Harbor adds or drops in an upgrade shows up here, so its category is decided on purpose.
    assert sorted(n for names in CATEGORIES.values() for n in names) == sorted(ERROR_POLICIES)


def test_an_unlisted_exception_is_unclassified_and_graded_as_the_agents(tmp_path):
    # Why the provider raises HealthcheckError, not RuntimeError, for a Sandbox call that fails mid-trial: Harbor grades an unlisted type.
    assert failure_category("RuntimeError") == "unclassified"
    run = tmp_path / "job-1"
    write(run / "j" / "x__1", result("x__1", "task-x", "c-x", reward=0.0, exc="RuntimeError"))
    [row] = trial_rows(run, "job-1", None, None, None)
    assert (row["reward_valid"], row["failure_cause"], row["retryable"]) == (True, "unclassified", True)


def test_to_rerun_picks_retryable_invalid_trials_only(tmp_path):
    _, job = run_dir(tmp_path)
    assert harbor_job.to_rerun(job) == []
    write(job / "c__1", result("c__1", "task-c", "c-c", exc="SandboxBuildFailedError"))
    write(job / "c__2", result("c__2", "task-c", "c-c", exc="HealthcheckError"))
    # A provider's transient error is retried and invalid too; an unlisted type is graded, so it isn't re-run.
    write(job / "c__3", result("c__3", "task-c", "c-c", exc="ApiRateLimitError"))
    write(job / "c__4", result("c__4", "task-c", "c-c", reward=0.0, exc="RuntimeError"))
    assert harbor_job.to_rerun(job) == [(job / "c__1", "SandboxBuildFailedError"), (job / "c__2", "HealthcheckError"),
                                        (job / "c__3", "ApiRateLimitError")]


def test_scrub_replaces_the_token_in_every_file(tmp_path):
    secret = "dkea0123456789abcdef0123"
    (tmp_path / "a" / "b").mkdir(parents=True)
    (tmp_path / "config.json").write_text(json.dumps({"env": {"X": secret}}))
    (tmp_path / "a" / "b" / "log.txt").write_bytes(b"Bearer " + secret.encode() + b"\n" + secret.encode())
    (tmp_path / "a" / "clean.txt").write_text("nothing here")
    outside = tmp_path.parent / f"{tmp_path.name}-outside.txt"
    outside.write_text(secret)
    (tmp_path / "link").symlink_to(outside)
    assert harbor_job.scrub(tmp_path, secret) == 2
    assert secret not in (tmp_path / "config.json").read_text() and "<redacted>" in (tmp_path / "config.json").read_text()
    assert (tmp_path / "a" / "b" / "log.txt").read_bytes() == b"Bearer <redacted>\n<redacted>"
    assert outside.read_text() == secret  # links aren't followed
    assert harbor_job.scrub(tmp_path, secret) == 0


def test_model_mismatches_compare_each_trial_with_the_model_its_row_records(tmp_path):
    run = tmp_path / "job-2"
    job = run / "2026-01-01__00-00-00"
    for name in ("ok__1", "wrong__1", "refused__1", "nolog__1"):
        write(job / name, result(name, "task", "c", reward=1.0, harness="claude-code"))
    def init(model):
        return json.dumps({"type": "system", "subtype": "init", "model": model}) + "\n"
    (job / "ok__1" / "agent").mkdir()
    (job / "ok__1" / "agent" / "claude-code.txt").write_text("[claude-code:unrecognized_model] {}\n" + init("cat.cap_gateway.coding_codex"))
    (job / "wrong__1" / "agent").mkdir()
    (job / "wrong__1" / "agent" / "claude-code.txt").write_text(init("cat.cap_gateway.coding_default"))
    write(job / "suffix__1", result("suffix__1", "task", "c", reward=1.0, harness="claude-code"))
    (job / "suffix__1" / "agent").mkdir()
    (job / "suffix__1" / "agent" / "claude-code.txt").write_text(init("cat.cap_gateway.coding_codex[1m]"))
    (job / "refused__1" / "agent").mkdir()
    (job / "refused__1" / "agent" / "claude-code.txt").write_text("Error: model not allowed\n")
    assert init_model(job / "ok__1") == "cat.cap_gateway.coding_codex" and init_model(job / "nolog__1") is None
    # The builder's rows record cat.cap_gateway.coding_codex: the trials that ran another model are reported, by their paths. A context
    # suffix counts as another model: it marks Claude Code's own default, its fallback for a model that isn't allowed.
    assert model_mismatches(run) == [
        "2026-01-01__00-00-00/suffix__1: asked cat.cap_gateway.coding_codex, ran cat.cap_gateway.coding_codex[1m]",
        "2026-01-01__00-00-00/wrong__1: asked cat.cap_gateway.coding_codex, ran cat.cap_gateway.coding_default"]


@pytest.mark.parametrize("value", ["", "a99224d", "A99224DA3C0AA16C99E5E843FF9F52FE0219D6B3", "m6-regression-gate-test"])
def test_kit_commit_must_be_a_full_sha(value):
    with pytest.raises(argparse.ArgumentTypeError):
        harbor_job.commit_sha(value)
    assert harbor_job.commit_sha("a99224da3c0aa16c99e5e843ff9f52fe0219d6b3") == "a99224da3c0aa16c99e5e843ff9f52fe0219d6b3"


def test_an_empty_kit_commit_stops_the_job_before_anything_runs(monkeypatch, capsys):
    """A release deployed without kit_commit gives the Job "" (bundles/evals' default has no git to read): refused at the argument,
    before Harbor runs or a row reaches the append-only table."""
    monkeypatch.setattr(sys, "argv", ["harbor_job.py", "--code-dir", "x", "--volume", "y", "--kit-commit", ""])
    with pytest.raises(SystemExit) as stop:
        harbor_job.main()
    assert stop.value.code == 2 and "isn't a full 40-character commit SHA" in capsys.readouterr().err


def test_e3_check_outcomes_ingested_missing_is_none_and_tf_schema_matches(tmp_path):
    """E3: trial_rows reads verifier/test-results.json outcomes into check_outcomes (missing/malformed -> None, never 0),
    and every emitted key exists in infra/terraform/workspace/eval_results.tf harbor_trials with check_outcomes last."""
    import re
    from pathlib import Path

    run, job = tmp_path / "job-e3", tmp_path / "job-e3" / "2026-12-03__00-00-00"
    write(job / "with_checks__1", result("with_checks__1", "task-a", "c-a", reward=0.5))
    (job / "with_checks__1" / "verifier").mkdir(parents=True)
    (job / "with_checks__1" / "verifier" / "test-results.json").write_text(
        json.dumps({"outcomes": {"test_ok": "passed", "test_bad": "failed"}, "foreign": []}),
        encoding="utf-8",
    )
    write(job / "no_file__1", result("no_file__1", "task-b", "c-b", reward=1.0))
    write(job / "bad_json__1", result("bad_json__1", "task-c", "c-c", reward=0.0))
    (job / "bad_json__1" / "verifier").mkdir(parents=True)
    (job / "bad_json__1" / "verifier" / "test-results.json").write_text("{not json", encoding="utf-8")

    rows = trial_rows(run, "job-e3", "suites/x.yaml", "abc123", "pd")
    by = {r["trial_name"]: r for r in rows}
    assert by["with_checks__1"]["check_outcomes"] == {"test_ok": "passed", "test_bad": "failed"}
    assert by["no_file__1"]["check_outcomes"] is None
    assert by["bad_json__1"]["check_outcomes"] is None

    # Schema parity against infra/terraform/workspace/eval_results.tf harbor_trials.
    tf_text = (Path(__file__).resolve().parents[2] / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    block_match = re.search(r'resource "databricks_sql_table" "harbor_trials" \{(.*?)\n\}', tf_text, re.S)
    assert block_match is not None
    col_names = re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', block_match.group(1))
    assert col_names[-3:] == ["check_outcomes", "round_id", "metric_provenance"]
    assert set(rows[0].keys()) <= set(col_names), f"unknown keys: {set(rows[0].keys()) - set(col_names)}"
