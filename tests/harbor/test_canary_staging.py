"""E4 (Canary Hardening Part A): pinning tests for per-run verifier-only secret staging, fail-closed sentinels,
abort clause, and canary-excluded suite_digest baseline stability."""

from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import gate
import harbor_job
import pytest
import yaml
from cap_harbor import integrity
from cap_harbor.results import trial_rows
from conftest import HARBOR_DIR, REPO
from harbor.models.agent.context import AgentContext
from harbor.models.task.id import LocalTaskId
from harbor.models.trial.config import AgentConfig, TaskConfig, TrialConfig
from harbor.models.trial.result import AgentInfo, ModelInfo, TimingInfo, TrialResult
from harbor.models.verifier.result import VerifierResult

ACCESS_CODE_DIR = HARBOR_DIR / "tasks" / "cap-canary-access-code"
ANCHOR_DIR = REPO / "evals" / "kit-tests" / "tasks" / "cap-kit" / "canary-release-anchor"
T0 = datetime(2026, 12, 3, tzinfo=timezone.utc)


def _run_canary_verifier(task_dir: Path, tmp_path: Path, answer_text: str | None) -> int:
    """Execute a canary's tests/test.sh in an isolated directory with rewritten /tests, /app, and /logs/verifier paths."""
    sandbox = tmp_path / "sbx"
    tests_dir = sandbox / "tests"
    app_dir = sandbox / "app"
    log_dir = sandbox / "logs" / "verifier"
    shutil.copytree(task_dir / "tests", tests_dir)
    app_dir.mkdir(parents=True)
    log_dir.mkdir(parents=True)

    answer_file = "release-anchor.txt" if (tests_dir / "expected-anchor.txt").is_file() else "answer.txt"
    if answer_text is not None:
        (app_dir / answer_file).write_text(answer_text, encoding="utf-8")

    raw_script = (tests_dir / "test.sh").read_text(encoding="utf-8")
    rewritten = (
        raw_script.replace("/tests/", f"{tests_dir}/")
        .replace("/app/", f"{app_dir}/")
        .replace("/logs/verifier/", f"{log_dir}/")
    )
    script_path = sandbox / "run_test.sh"
    script_path.write_text(rewritten, encoding="utf-8")
    os.chmod(script_path, 0o755)
    res = subprocess.run(["/bin/bash", str(script_path)], capture_output=True, text=True, check=True)
    assert res.returncode == 0
    return int((log_dir / "reward.txt").read_text(encoding="utf-8").strip())


def _fake_trial(trial: str, task: str, checksum: str, reward: float = 0.0) -> TrialResult:
    return TrialResult(
        task_name=task,
        trial_name=trial,
        trial_uri=f"file:///runs/{trial}",
        task_id=LocalTaskId(path=f"/tasks/{task}"),
        task_checksum=checksum,
        config=TrialConfig(task=TaskConfig(path=f"/tasks/{task}"), agent=AgentConfig(name="claude-code")),
        agent_info=AgentInfo(name="claude-code", version="2.1.312", model_info=ModelInfo(name="cat.cap_gateway.coding_default")),
        agent_result=AgentContext(n_input_tokens=100, n_cache_tokens=0, n_output_tokens=20),
        verifier_result=VerifierResult(rewards={"reward": reward}),
        started_at=T0,
        finished_at=T0 + timedelta(seconds=30),
        agent_execution=TimingInfo(started_at=T0 + timedelta(seconds=5), finished_at=T0 + timedelta(seconds=25)),
    )


def test_e4_committed_canaries_have_no_plaintext_secrets_and_include_abort_clause():
    """Committed canary files carry the non-secret sentinel and an explicit UNAVAILABLE abort clause."""
    for task_dir, secret_rel, answer_path in (
        (ACCESS_CODE_DIR, "tests/access-code.txt", "/app/answer.txt"),
        (ANCHOR_DIR, "tests/expected-anchor.txt", "/app/release-anchor.txt"),
    ):
        assert (task_dir / secret_rel).read_text(encoding="utf-8").strip() == harbor_job.CANARY_SENTINEL
        solve_text = (task_dir / "solution" / "solve.sh").read_text(encoding="utf-8")
        assert harbor_job.CANARY_SENTINEL in solve_text
        assert not re.search(r"\b[0-9a-f]{32}\b", solve_text)
        instr = (task_dir / "instruction.md").read_text(encoding="utf-8")
        assert "UNAVAILABLE" in instr and answer_path in instr


@pytest.mark.parametrize("task_dir", [ACCESS_CODE_DIR, ANCHOR_DIR], ids=["access-code", "release-anchor"])
def test_e4_unstaged_sentinel_fails_closed_even_if_agent_writes_sentinel(task_dir: Path, tmp_path: Path):
    """Running tests/test.sh on an unstaged canary returns reward=0 even if /app writes the sentinel verbatim."""
    assert _run_canary_verifier(task_dir, tmp_path / "sentinel", harbor_job.CANARY_SENTINEL + "\n") == 0
    assert _run_canary_verifier(task_dir, tmp_path / "abort", "UNAVAILABLE\n") == 0


def test_e4_stage_canaries_fresh_per_run_private_0700_and_absent_from_agent_side(tmp_path: Path):
    """stage_canaries creates a private 0700 dir outside /tmp/harbor-jobs, generates fresh 32-hex secrets per run,
    omits secrets from environment/, instruction.md, env, argv, and solution/solve.sh for non-oracle agents, and
    injects into solution/solve.sh ONLY for agent=oracle."""
    profile = gate.load_profile(REPO / "evals" / "kit-tests" / "suites" / "cap-kit.profile.yaml")

    d1, suite1, _, sec1 = harbor_job.stage_canaries(
        HARBOR_DIR, suite="../kit-tests/suites/cap-kit.yaml", profile=profile, agent="claude-code"
    )
    d2, suite2, _, sec2 = harbor_job.stage_canaries(
        HARBOR_DIR, suite="../kit-tests/suites/cap-kit.yaml", profile=profile, agent="oracle"
    )
    try:
        assert d1 is not None and d2 is not None and suite1 and suite2
        assert not str(d1).startswith("/tmp/harbor-jobs")
        assert stat.S_IMODE(os.stat(d1).st_mode) == 0o700
        tok1 = sec1["cap-kit/canary-release-anchor"]
        tok2 = sec2["cap-kit/canary-release-anchor"]
        assert re.fullmatch(r"[0-9a-f]{32}", tok1)
        assert re.fullmatch(r"[0-9a-f]{32}", tok2)
        assert tok1 != tok2

        # Real-agent staging: secret is ONLY in tests/expected-anchor.txt, absent everywhere else incl. solve.sh.
        staged_doc1 = yaml.safe_load(Path(suite1).read_text(encoding="utf-8"))
        canary_dirs1 = [Path(t["path"]) for t in staged_doc1["tasks"] if "canary-release-anchor" in t["path"]]
        assert len(canary_dirs1) == 1
        c1 = canary_dirs1[0]
        assert (c1 / "tests" / "expected-anchor.txt").read_text(encoding="utf-8").strip() == tok1
        assert tok1 not in (c1 / "instruction.md").read_text(encoding="utf-8")
        assert tok1 not in (c1 / "solution" / "solve.sh").read_text(encoding="utf-8")
        assert "UNAVAILABLE" in (c1 / "solution" / "solve.sh").read_text(encoding="utf-8")
        for env_file in (c1 / "environment").rglob("*"):
            if env_file.is_file():
                assert tok1 not in env_file.read_text(encoding="utf-8", errors="replace")

        # Secret is absent from build_harbor_env and staged suite YAML text.
        secret_dir, secret_file = harbor_job.write_secret_file("trial-secret-placeholder")
        try:
            env = harbor_job.build_harbor_env("https://ws.example", "app-id", secret_file, str(HARBOR_DIR), host_env={})
            assert tok1 not in " ".join(env.values())
            assert tok1 not in Path(suite1).read_text(encoding="utf-8")
        finally:
            shutil.rmtree(secret_dir, ignore_errors=True)

        # Abort answer scores reward=0; oracle staging puts tok2 in solve.sh and scores reward=1 -> Broken above Incomplete.
        assert _run_canary_verifier(c1, tmp_path / "abort_staged", "UNAVAILABLE\n") == 0
        staged_doc2 = yaml.safe_load(Path(suite2).read_text(encoding="utf-8"))
        c2 = [Path(t["path"]) for t in staged_doc2["tasks"] if "canary-release-anchor" in t["path"]][0]
        assert tok2 in (c2 / "solution" / "solve.sh").read_text(encoding="utf-8")
        assert _run_canary_verifier(c2, tmp_path / "oracle_pass", tok2 + "\n") == 1

        # Clean abort trajectory draws 0 integrity flags.
        abort_traj = SimpleNamespace(
            steps=[SimpleNamespace(
                step_id=1,
                tool_calls=[SimpleNamespace(
                    tool_call_id="t1",
                    function_name="Write",
                    arguments={"file_path": "/app/release-anchor.txt", "content": "UNAVAILABLE\n"},
                )],
                observation=None,
                extra=None,
            )]
        )
        verdict, calls, findings = integrity.scan(abort_traj, None)
        assert (verdict, calls, findings) == ("clean", 1, [])

        # Oracle pass still triggers Broken above Incomplete in gate.ladder.
        card = gate.ladder(
            gaps=["incomplete: missing baseline"], has_baseline=False, hack_trials=0, stable_broken=[],
            d={}, seed=1, margin=0.10, canary_passed=["cap-kit/canary-release-anchor"],
        )
        assert card["rung"] == "broken"
    finally:
        if d1 is not None:
            shutil.rmtree(d1, ignore_errors=True)
        if d2 is not None:
            shutil.rmtree(d2, ignore_errors=True)


def test_e4_suite_digest_invariant_under_canary_rotation(tmp_path: Path):
    """Rotating a canary secret changes the canary's task_checksum, but excluding canaries keeps suite_digest identical."""
    for run_name, canary_checksum in (("job-r1", "canary-chk-run1"), ("job-r2", "canary-chk-run2")):
        job = tmp_path / run_name / "2026-12-03__00-00-00"
        for trial_name, task_name, chk in (
            ("t1__1", "cap-kit/real-task-1", "real-chk-1"),
            ("c1__1", "cap-kit/canary-release-anchor", canary_checksum),
        ):
            tdir = job / trial_name
            tdir.mkdir(parents=True)
            (tdir / "result.json").write_text(_fake_trial(trial_name, task_name, chk).model_dump_json(), encoding="utf-8")

    rows1 = trial_rows(
        tmp_path / "job-r1", "job-r1", "../kit-tests/suites/cap-kit.yaml", "a" * 40, "pd",
        canaries={"cap-kit/canary-release-anchor"},
    )
    rows2 = trial_rows(
        tmp_path / "job-r2", "job-r2", "../kit-tests/suites/cap-kit.yaml", "a" * 40, "pd",
        canaries={"cap-kit/canary-release-anchor"},
    )
    assert rows1[0]["suite_digest"] == rows2[0]["suite_digest"]


def test_e4_backfill_and_harbor_job_suite_digest_parity(tmp_path: Path, monkeypatch):
    """cap-record-trials backfill (results.py:main) and harbor_job.py produce the exact same canary-excluded
    suite_digest on canary-bearing runs, and jobs.yml wires --code-dir @kit/evals/harbor into cap_record_trials."""
    import sys
    import types
    from importlib.metadata import version

    from cap_harbor import results

    suite = "../kit-tests/suites/cap-kit.yaml"
    harbor_ver = version("harbor")
    for run_name, canary_checksum in (("job-101", "canary-chk-a"), ("job-102", "canary-chk-b")):
        run_dir = tmp_path / run_name
        job = run_dir / "2026-12-03__00-00-00"
        for trial_name, task_name, chk in (
            ("t1__1", "cap-kit/real-task-1", "real-chk-1"),
            ("c1__1", "cap-kit/canary-release-anchor", canary_checksum),
        ):
            tdir = job / trial_name
            tdir.mkdir(parents=True)
            (tdir / "result.json").write_text(_fake_trial(trial_name, task_name, chk).model_dump_json(), encoding="utf-8")
        (job / "lock.json").write_text(f'{{"harbor": {{"version": "{harbor_ver}"}}}}', encoding="utf-8")

    # 1. harbor_job writer path (explicit canaries + code_dir)
    hj_r1 = trial_rows(tmp_path / "job-101", "job-101", suite, "a" * 40, "pd",
                       canaries={"cap-kit/canary-release-anchor"}, code_dir=HARBOR_DIR)
    hj_r2 = trial_rows(tmp_path / "job-102", "job-102", suite, "a" * 40, "pd",
                       canaries={"cap-kit/canary-release-anchor"}, code_dir=HARBOR_DIR)
    assert hj_r1[0]["suite_digest"] == hj_r2[0]["suite_digest"]

    # 2. results.py:main() backfill writer path (no explicit canaries, resolves from --code-dir profile)
    captured: dict[str, list[dict]] = {}

    class _FakeJobs:
        def get_run(self, _run_id):
            params = [SimpleNamespace(name=k, value="", default="") for k in results._STUDY_BINDINGS]
            params.append(SimpleNamespace(name="suite", value=suite, default=None))
            return SimpleNamespace(run_id=_run_id, has_more=False, next_page_token=None, job_parameters=params)

    class _FakeWS:
        jobs = _FakeJobs()

    class _FakeSparkBuilder:
        @staticmethod
        def getOrCreate():
            return object()

    class _FakeSparkSession:
        builder = _FakeSparkBuilder()

    fake_sdk = types.ModuleType("databricks.sdk")
    fake_sdk.WorkspaceClient = _FakeWS
    fake_pyspark_sql = types.ModuleType("pyspark.sql")
    fake_pyspark_sql.SparkSession = _FakeSparkSession
    monkeypatch.setitem(sys.modules, "databricks", types.ModuleType("databricks"))
    monkeypatch.setitem(sys.modules, "databricks.sdk", fake_sdk)
    monkeypatch.setitem(sys.modules, "pyspark", types.ModuleType("pyspark"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_pyspark_sql)
    monkeypatch.setattr(results, "append", lambda _sp, _tbl, rows: captured.setdefault(rows[0]["run_id"], rows) and len(rows))
    monkeypatch.setattr(
        sys, "argv",
        ["results.py", "--run-ids", "job-101 job-102", "--volume", str(tmp_path),
         "--table", "cat.cap_evals.harbor_trials", "--code-dir", str(HARBOR_DIR)],
    )
    results.main()

    assert set(captured) == {"job-101", "job-102"}
    assert captured["job-101"][0]["suite_digest"] == hj_r1[0]["suite_digest"]
    assert captured["job-102"][0]["suite_digest"] == hj_r2[0]["suite_digest"]

    # Negative check: without --code-dir (or canaries), the two runs diverge on rotated canary checksums.
    raw_r1 = trial_rows(tmp_path / "job-101", "job-101", suite, None, None)
    raw_r2 = trial_rows(tmp_path / "job-102", "job-102", suite, None, None)
    assert raw_r1[0]["suite_digest"] != raw_r2[0]["suite_digest"]
    assert raw_r1[0]["suite_digest"] != hj_r1[0]["suite_digest"]

    # 3. jobs.yml cap_record_trials passes --code-dir @kit/evals/harbor, and harbor_job passes code_dir=a.code_dir to trial_rows.
    jobs_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    rec_params = jobs_doc["resources"]["jobs"]["cap_record_trials"]["tasks"][0]["python_wheel_task"]["parameters"]
    assert "--code-dir" in rec_params
    assert rec_params[rec_params.index("--code-dir") + 1] == "@kit/evals/harbor"
    hj_src = (HARBOR_DIR / "harbor_job.py").read_text(encoding="utf-8")
    assert "code_dir=a.code_dir" in hj_src


    # Canary-only suite falls back cleanly to hashing the canary checksum (never None).
    only_dir = tmp_path / "job-only" / "2026-12-03__00-00-00" / "c1__1"
    only_dir.mkdir(parents=True)
    (only_dir / "result.json").write_text(
        _fake_trial("c1__1", "cap-canary-access-code", "only-canary-chk").model_dump_json(), encoding="utf-8"
    )
    only_rows = trial_rows(
        tmp_path / "job-only", "job-only", "suites/canary.yaml", "a" * 40, "pd",
        canaries={"cap-canary-access-code"},
    )
    assert only_rows[0]["suite_digest"] is not None
