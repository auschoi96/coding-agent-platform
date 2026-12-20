"""Synthetic quality exports only. No real scanners, Spark session or table writes."""

import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from cap_harbor import quality, results


@pytest.fixture
def exports(tmp_path, monkeypatch):
    monkeypatch.setattr(quality, "findings", lambda root: [])
    monkeypatch.setattr(quality, "tools_version", Mock(return_value="synthetic tools"))
    run = tmp_path / "job-7"
    task = tmp_path / "task"
    (task / "solution").mkdir(parents=True)
    (task / "solution/solve.sh").write_text("diff --git a/code.py b/code.py\n+fixed\n")
    paths = ["task", str(task), "missing", None, "task", "task"]
    exports = []
    for i, path in enumerate(paths):
        trial = run / ("excluded" if i == 5 else "batch") / str(i)
        export = trial / "verifier/quality"
        (export / "agent").mkdir(parents=True)
        (export / "changed.txt").write_text("A code.py\n")
        (export / "agent/code.py").write_text("fixed\n" * (i + 1))
        (trial / "result.json").write_text(json.dumps({
            "config": {"task": {"path": path}}, "id": i, "trial_name": f"trial-{9 - i}",
            "task_name": f"task-{i}", "agent_info": {"name": "fake"},
        }))
        exports.append(export)
    # Results without a quality export are skipped before even parsing the file.
    skipped = run / "batch/skipped"
    skipped.mkdir()
    (skipped / "result.json").write_text("invalid")
    return exports


def test_three_scans_refill_out_of_order_but_match_serial_rows(tmp_path, exports, monkeypatch):
    clock = Mock()
    clock.now.return_value = datetime(2026, 1, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(quality, "datetime", clock)
    score = quality.score
    expected = [score(export, None if i in (2, 3) else tmp_path / "task") for i, export in enumerate(exports)]
    first_three = threading.Barrier(3, timeout=5)
    last_started = threading.Event()
    lock = threading.Lock()
    active = peak = 0
    finished = []

    def staggered(export, task_dir):
        nonlocal active, peak
        i = exports.index(export)
        with lock:
            active += 1
            peak = max(active, peak)
        if i < 3:
            first_three.wait()
        # Two slow trials must not prevent the third slot from taking more work.
        if i < 2:
            assert last_started.wait(5)
        if i == 5:
            last_started.set()
        row = score(export, task_dir)
        with lock:
            finished.append(i)
            active -= 1
        return row

    monkeypatch.setattr(quality, "score", staggered)
    rows = quality.trial_rows(tmp_path / "job-7", "job-7", tmp_path)
    assert peak == 3 and active == 0
    assert finished[:3] == [2, 3, 4]
    quality.tools_version.assert_called_once_with()
    clock.now.assert_called_once_with(timezone.utc)
    assert rows == [
        {
            "run_id": "job-7", "trial_id": str(i), "trial_name": f"trial-{9 - i}", "task_name": f"task-{i}",
            "harness": "fake", "scored_at": clock.now.return_value, "tools": "synthetic tools", **row,
        }
        for i, row in enumerate(expected)
    ]


def test_scan_error_stops_submission_drains_siblings_and_never_appends(tmp_path, exports, monkeypatch):
    submitted = []
    started = threading.Barrier(3, timeout=5)
    later_failed = threading.Event()
    closing = threading.Event()
    drained = threading.Event()

    class ObservedPool(ThreadPoolExecutor):
        # Use the actual futures to control failure order without timing assumptions.
        def submit(self, *args, **kwargs):
            future = super().submit(*args, **kwargs)
            submitted.append(future)
            if len(submitted) == 3:
                future.add_done_callback(lambda _: later_failed.set())
            return future

        def shutdown(self, *args, **kwargs):
            closing.set()
            return super().shutdown(*args, **kwargs)

    score = quality.score

    def fail(export, task_dir):
        if export == exports[0]:
            return score(export, task_dir)  # A completed row must stay buffered.
        started.wait()
        if export == exports[2]:
            raise ValueError("later trial failed first")
        if export == exports[1]:
            assert later_failed.wait(5)
            raise OSError("first failure in path order")
        assert closing.wait(5)
        drained.set()
        return {}

    monkeypatch.setattr(results, "ThreadPoolExecutor", ObservedPool)
    monkeypatch.setattr(quality, "score", fail)
    sql = SimpleNamespace(SparkSession=SimpleNamespace(builder=SimpleNamespace(getOrCreate=object)))
    monkeypatch.setitem(sys.modules, "pyspark", SimpleNamespace(sql=sql))
    monkeypatch.setitem(sys.modules, "pyspark.sql", sql)
    monkeypatch.setattr(results, "append", Mock())
    monkeypatch.setattr(sys, "path", sys.path.copy())
    monkeypatch.setattr(sys, "argv", [
        "quality.py", "--volume", str(tmp_path), "--code-dir", str(tmp_path),
        "--run-ids", "job-7", "--table", "synthetic.quality",
    ])
    with pytest.raises(OSError, match="first failure in path order"):
        quality.main()
    assert len(submitted) == 4 and all(f.done() for f in submitted)
    assert drained.is_set()
    results.append.assert_not_called()


def test_exported_trial_still_requires_valid_result(tmp_path, exports):
    (exports[4].parents[1] / "result.json").write_text("invalid")
    with pytest.raises(json.JSONDecodeError):
        quality.trial_rows(tmp_path / "job-7", "job-7", tmp_path)


@pytest.mark.parametrize(("tool", "status", "output"), [
    ("ruff", -9, ""),
    ("ruff", 1, "[]"),
    ("ruff", 0, "{}"),
    ("ruff", 0, "  "),
    ("bandit", 1, '{"results":[]}'),
    ("bandit", 2, '{"results":[]}'),
    ("bandit", 0, "{}"),
    ("bandit", 1, "invalid output"),
    ("detect_secrets", 1, '{"results":{}}'),
    ("detect_secrets", 0, "{}"),
    ("detect_secrets", 0, ""),
])
def test_unsuccessful_scanner_cannot_report_zero_findings(tmp_path, monkeypatch, tool, status, output):
    (tmp_path / "file.py").write_text("value = 1\n")
    normal = {"ruff": "[]", "bandit": '{"results":[]}', "detect_secrets": '{"results":{}}'}

    def scan(args, **kwargs):
        name = args[2]
        assert kwargs["cwd"] == tmp_path
        assert name != "detect_secrets" or "--no-verify" in args
        if name == tool:
            return SimpleNamespace(returncode=status, stdout=output, stderr="private diagnostic")
        return SimpleNamespace(returncode=0, stdout=normal[name])

    monkeypatch.setattr(quality.importlib.util, "find_spec", lambda _: object())
    monkeypatch.setattr(quality.subprocess, "run", scan)
    with pytest.raises(RuntimeError, match="unavailable") as error:
        quality.findings(tmp_path)
    assert "private diagnostic" not in str(error.value)


@pytest.mark.parametrize(("status", "partial"), [(1, False), (0, True), (1, True)])
def test_bandit_counts_findings_and_discloses_unparsed_files(tmp_path, monkeypatch, capsys, status, partial):
    (tmp_path / "file.py").write_text("value = 1\n")
    finding = {"test_id": "synthetic", "filename": "./file.py", "issue_severity": "LOW", "line_number": 1}
    bandit = {"results": [finding] if status else [], "errors": [{"reason": "private diagnostic"}] if partial else []}
    reports = {"ruff": [], "bandit": bandit, "detect_secrets": {"results": {}}}

    def scan(args, **kwargs):
        name = args[2]
        return SimpleNamespace(returncode=status if name == "bandit" else 0, stdout=json.dumps(reports[name]))

    monkeypatch.setattr(quality.importlib.util, "find_spec", lambda _: object())
    monkeypatch.setattr(quality.subprocess, "run", scan)
    expected = [
        {"tool": "bandit", "rule": "synthetic", "file": "file.py", "line": 1, "message": "", "severity": "LOW"}
    ]
    assert quality.findings(tmp_path) == (expected if status else [])
    message = capsys.readouterr().out
    assert ("Bandit reported file errors" in message) == partial
    assert "private diagnostic" not in message
