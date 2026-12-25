"""Synthetic known-answer controls. No real Harbor runs, credentials or Jobs."""

import hashlib
import io
import json
import os
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from cap_harbor import known_answer as ka

TASKS = ("zulu", "alpha")
PLAN = [(task, kind) for task in TASKS for kind in ("reference", "nop", "weak")]
TRIAL_REF = "synthetic.trial.reference"
PARENT = 781234567890123
PROGRESS = [f"CAP_KNOWN_ANSWER_PROGRESS_V1 {PARENT} {n} 6\n" for n in range(7)]


@pytest.fixture
def check(tmp_path, monkeypatch):
    # Keep the suite deliberately unsorted. Each simple script has three controls
    # and no parseable patch, so the three diff-based mutants are excluded.
    code = tmp_path / "harbor"
    for name in TASKS:
        solution = code / "tasks" / name / "solution"
        solution.mkdir(parents=True)
        (solution / "solve.sh").write_text(f"echo original-{name}\n")
        (solution / "weak.sh").write_text(f"echo weak-{name}\n")
    (code / "demo.yaml").write_text("tasks:\n  - path: tasks/zulu\n  - path: tasks/alpha\n")
    monkeypatch.syspath_prepend(str(code))
    return dict(
        code_dir=code, volume_root=tmp_path / "runs", suite="demo.yaml",
        check_id="job-99", trial_secret=TRIAL_REF, trial_client_id="synthetic-client",
    )


def _arg(cmd, flag):
    return cmd[cmd.index(flag) + 1]


def _assert_scope(cmd):
    assert os.environ.get("CAP_TRIAL_SECRET") == TRIAL_REF
    assert os.environ.get("HARBOR_TELEMETRY") == "0"
    assert "--trial-secret" not in cmd and all(TRIAL_REF not in arg for arg in cmd)


def test_bounded_controls_report_in_plan_order_and_stream_as_they_finish(check, monkeypatch):
    monkeypatch.delenv("CAP_TRIAL_SECRET", raising=False)
    monkeypatch.delenv("HARBOR_TELEMETRY", raising=False)
    # Worker scopes can appear to restore correctly by chance if the
    # last runner to return was also the first to enter.
    coordinator = threading.current_thread()
    setenv = type(os.environ).__setitem__

    def check_writer(env, key, value):
        if key in {"CAP_TRIAL_SECRET", "HARBOR_TELEMETRY"}:
            assert threading.current_thread() is coordinator
        setenv(env, key, value)

    monkeypatch.setattr(type(os.environ), "__setitem__", check_writer)
    started = threading.Barrier(3, timeout=5)
    progress = [threading.Event() for _ in PROGRESS]

    class LiveOutput(io.StringIO):
        def flush(self):
            super().flush()
            for event, line in zip(progress, PROGRESS):
                if self.getvalue().endswith(line):
                    event.set()

    output = LiveOutput()
    monkeypatch.setattr(sys, "stdout", output)
    lock = threading.Lock()
    active = peak = 0
    staged, finished = {}, []
    ids = [f"job-99-{i:03d}-{task}-{kind}" for i, (task, kind) in enumerate(PLAN)]

    def runner(cmd, cwd):
        nonlocal active, peak
        run_id = _arg(cmd, "--run-id")
        i = ids.index(run_id)
        task, kind = PLAN[i]
        path = Path(_arg(cmd, "--task-path")).resolve()
        with lock:
            active += 1
            peak = max(peak, active)
            assert path not in staged.values() and run_id not in staged
            staged[run_id] = path
        assert cwd == check["code_dir"]
        assert progress[0].is_set()
        _assert_scope(cmd)
        script = "weak" if kind == "weak" else "original"
        assert (path / "solution" / "solve.sh").read_text() == f"echo {script}-{task}\n"
        (path / "marker").write_text(run_id)
        if i < 3:
            started.wait()
        # Hold the first two slots while the third handles the rest. The
        # coordinator must publish even the two scoring errors before we return.
        if i < 2:
            assert progress[5 - i].wait(5)
        _assert_scope(cmd)
        assert (path / "marker").read_text() == run_id
        assert not list(check["volume_root"].rglob("report.json"))
        root = Path(_arg(cmd, "--volume"))
        assert root == check["volume_root"] / "_known_answer" / "_runs" / "job-99"
        trial = root / run_id / "batch" / "trial"
        (trial / "verifier").mkdir(parents=True)
        checksum = ("b" if task == "zulu" else "a") * 64 if kind == "reference" else "c" * 64
        (trial / "result.json").write_text(json.dumps({"task_checksum": checksum}))
        if i != 4:
            (trial / "verifier" / "reward.txt").write_text("1" if i in (0, 2) else "0")
        with lock:
            active -= 1
            finished.append(i)
        return subprocess.CompletedProcess(cmd, 7 if i == 5 else 0, "private output", "private diagnostic")

    report = ka.run_known_answer_check(**check, job_run_id=PARENT, runner=runner)
    assert peak == 3 and active == 0
    assert finished == [2, 3, 4, 5, 1, 0]
    assert all(not path.exists() for path in staged.values())
    assert "CAP_TRIAL_SECRET" not in os.environ and "HARBOR_TELEMETRY" not in os.environ
    assert output.getvalue() == "".join(PROGRESS)
    assert all(event.is_set() for event in progress)
    rows = report["results"]
    assert [(r["task"], r["kind"]) for r in rows] == PLAN
    assert [r["run_id"] for r in rows] == ids
    assert [r["reward"] for r in rows] == [1, 0, 1, 0, None, None]
    assert [r["error"] for r in rows] == [
        None, None, None, None, "verifier produced no finite numeric reward", "harbor oracle exited 7",
    ]
    assert rows[-1]["stderr_tail"] == "private diagnostic"
    assert (report["known_good"], report["fn"], report["known_bad"], report["fp"]) == (2, 1, 2, 1)
    assert report["errors"] == 2 and report["missed_by_kind"] == {"weak": 1}
    assert report["excluded_count"] == 6
    digest = hashlib.sha256(("a" * 64 + "\n" + "b" * 64).encode()).hexdigest()
    assert report["suite_digest"] == digest
    saved = check["volume_root"] / "_known_answer" / digest / "report.json"
    assert json.loads(saved.read_text()) == {k: v for k, v in report.items() if k != "report_path"}


def test_fatal_runner_drains_active_siblings_before_cleanup_and_never_publishes(check, monkeypatch, capsysbinary):
    original_ref = "synthetic.outer.reference"
    monkeypatch.setenv("CAP_TRIAL_SECRET", original_ref)
    monkeypatch.setenv("HARBOR_TELEMETRY", "0")
    started = threading.Barrier(3, timeout=5)
    draining = threading.Event()
    calls, joined = [], []
    shutdown = ThreadPoolExecutor.shutdown

    def signal_shutdown(pool, *args, **kwargs):
        # Release the siblings only once the coordinator has seen the fatal error.
        draining.set()
        return shutdown(pool, *args, **kwargs)

    monkeypatch.setattr(ThreadPoolExecutor, "shutdown", signal_shutdown)

    def runner(cmd, cwd):
        calls.append(_arg(cmd, "--run-id"))
        _assert_scope(cmd)
        run_id = _arg(cmd, "--run-id")
        assert "-zulu-" in run_id
        started.wait()
        if run_id.endswith("-reference"):
            raise RuntimeError("private fatal detail")
        assert draining.wait(5)
        _assert_scope(cmd)
        assert Path(_arg(cmd, "--task-path")).is_dir()
        joined.append(run_id)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    with pytest.raises(RuntimeError, match="private fatal detail"):
        ka.run_known_answer_check(**check, job_run_id=PARENT, runner=runner)
    assert sorted(calls) == ["job-99-000-zulu-reference", *sorted(joined)]
    assert sorted(joined) == ["job-99-001-zulu-nop", "job-99-002-zulu-weak"]
    assert os.environ["CAP_TRIAL_SECRET"] == original_ref
    assert os.environ["HARBOR_TELEMETRY"] == "0"
    assert not list(check["volume_root"].rglob("report.json"))
    captured = capsysbinary.readouterr()
    assert captured.out == PROGRESS[0].encode("ascii") and not captured.err


@pytest.mark.parametrize("job_run_id,dry_run", [(None, False), ("", False), (PARENT, True)])
def test_no_progress_for_inferred_check_id_or_dry_run(check, job_run_id, dry_run, capsysbinary):
    def runner(cmd, cwd):
        assert not dry_run
        return subprocess.CompletedProcess(cmd, 1, "", "private diagnostic")

    ka.run_known_answer_check(**check, job_run_id=job_run_id, dry_run=dry_run, runner=runner)
    assert capsysbinary.readouterr() == (b"", b"")
    if dry_run:
        assert not check["volume_root"].exists()


def test_job_stdout_is_exact_ascii_progress_then_json_even_if_every_score_errors(check, monkeypatch, capsysbinary):
    def runner(cmd, cwd):
        return subprocess.CompletedProcess(cmd, 1, "private output", "private diagnostic")

    monkeypatch.setattr(ka, "_default_runner", runner)
    ka.main([
        "--code-dir", str(check["code_dir"]), "--volume", str(check["volume_root"]),
        "--suite", check["suite"], "--check-id", check["check_id"], "--job-run-id", str(PARENT),
        "--trial-secret", TRIAL_REF, "--trial-client-id", check["trial_client_id"],
    ])
    captured = capsysbinary.readouterr()
    lines = captured.out.splitlines(keepends=True)
    assert lines[:-1] == [line.encode("ascii") for line in PROGRESS]
    assert not captured.err and b"private" not in captured.out and TRIAL_REF.encode() not in captured.out
    summary = json.loads(lines[-1])
    assert summary["job_run_id"] == PARENT and summary["check_id"] == "job-99"
    assert summary["errors"] == len(summary["cases"]) == 6
    assert summary["known_good"] == summary["known_bad"] == 0
    assert summary["calibration_precheck_v1"]["state"] == "unverified"


@pytest.mark.parametrize("count,expected", [(5, "insufficient_controls"), (12, "insufficient_controls"),
                                            (13, "eligible"), (14, "eligible")])
def test_before_paid_calibration_use_scored_negative_controls_only(count, expected):
    results = [{"kind": "reference", "expected": "pass", "reward": 1.0}]
    results += [{"kind": "nop" if i % 2 == 0 else "weak", "expected": "fail", "reward": 0.0}
                for i in range(count)]
    results += [{"kind": "stub_function", "expected": "fail", "error": True, "reward": None}]

    def inspect():
        report = ka.summarize_known_answer(results, [{"kind": "delete_change"}], suite_digest="a" * 64)
        return ka.calibration_precheck({**report, "job_run_id": PARENT})

    check = inspect()
    assert check["state"] == expected
    assert check["tested"] == count and check["falsePasses"] == 0
    assert check["upper"] == pytest.approx(1 - 0.025 ** (1 / count))
    results[0]["reward"] = 0.0
    assert inspect()["state"] == "reference_failed"
    results[0]["reward"] = results[1]["reward"] = 1.0
    assert inspect()["state"] == "empty_passed"
    results[1]["reward"], results[2]["reward"] = 0.0, 1.0
    assert inspect()["state"] == "false_passes"
