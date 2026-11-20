"""cap_harbor.results.trial_rows (one harbor_trials row per trial, from Harbor's own TrialResult model) and harbor_job's to_rerun and scrub,
on a synthetic run directory: <run>/<job>/<trial>/result.json, plus <run>/excluded/<trial>/ for a replaced attempt."""

import hashlib
import json
from datetime import datetime, timedelta, timezone

import harbor_job
from cap_harbor.results import init_model, model_mismatches, trial_rows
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
    (job / "lock.json").write_text(json.dumps({"trials": [{"skills": [{"name": "release-notes", "digest": "d1"}]}, {"skills": []}]}))
    return run, job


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

    # A timeout is the agent's failure: graded and valid, not re-run.
    timeout = by[("b__1", "AgentTimeoutError")]
    assert (timeout["reward"], timeout["reward_valid"], timeout["failure_cause"], timeout["retryable"]) == (
        0.0, True, "agent_exhausted_budget", False)
    # A verifier that wrote no reward: no reward, not valid, not re-run.
    lost = by[("b__2", "RewardFileNotFoundError")]
    assert (lost["reward"], lost["reward_valid"], lost["failure_cause"], lost["retryable"]) == (None, False, "verifier_failed", False)
    # The replaced attempt under excluded/ is recorded too, as an infra failure, with its message cut.
    sandbox = by[("a__2", "SandboxBuildFailedError")]
    assert (sandbox["reward_valid"], sandbox["failure_cause"], sandbox["retryable"]) == (False, "sandbox_failed", True)
    assert len(sandbox["exception_message"]) == 2000


def test_to_rerun_picks_retryable_invalid_trials_only(tmp_path):
    _, job = run_dir(tmp_path)
    assert harbor_job.to_rerun(job) == []
    write(job / "c__1", result("c__1", "task-c", "c-c", exc="SandboxBuildFailedError"))
    write(job / "c__2", result("c__2", "task-c", "c-c", exc="HealthcheckError"))
    assert harbor_job.to_rerun(job) == [(job / "c__1", "SandboxBuildFailedError"), (job / "c__2", "HealthcheckError")]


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
