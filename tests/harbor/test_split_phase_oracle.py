"""Unit, Tier-1/Tier-2 split-phase oracle, process-boundary, and anti-cheat tests for A1b.

Domain-agnostic fixtures only:
- Fixture 1 (Tier 1, `provenance: "oracle-recomputed"`): seeded affine-transform computation with writable `/app`
  SQLite/temp file check and randomized inputs (`oracle_eval.py prepare` / `grade` via `--seed-stdin`).
- Fixture 2 (Tier 2, `CAP_ORACLE_TIER=2`, `provenance: "parent-process"`): untainted grader measuring an isolated
  agent subprocess via `process_boundary.IsolatedGraderSession`, with two-sided seeded delay check and gating threshold.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HARBOR_ROOT = Path(__file__).resolve().parents[2] / "evals" / "harbor"
FROM_SESSION = HARBOR_ROOT / "task-template" / "from-session"
FROM_PR = HARBOR_ROOT / "task-template" / "from-pr"
RUN_TESTS_PY = FROM_SESSION / "tests" / "run_tests.py"
PROCESS_BOUNDARY_PY = FROM_SESSION / "tests" / "process_boundary.py"
VERIFY_SH = FROM_SESSION / "tests" / "verify.sh"

if str(HARBOR_ROOT) not in sys.path:
    sys.path.insert(0, str(HARBOR_ROOT))


def _load_pb():
    spec = importlib.util.spec_from_file_location("_test_pb", PROCESS_BOUNDARY_PY)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _write_tier1_task(root: Path, *, agent_code: str, extra_test_code: str = "") -> Path:
    """Build a self-contained Tier-1 (`oracle-recomputed`) template task in `root`."""
    tests_dir = root / "tests"
    hidden_dir = tests_dir / "hidden" / "tier1_verify"
    app_dir = root / "app"
    logs_dir = root / "logs"
    for d in (hidden_dir, app_dir, logs_dir):
        d.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(RUN_TESTS_PY, tests_dir / "run_tests.py")
    shutil.copyfile(PROCESS_BOUNDARY_PY, tests_dir / "process_boundary.py")
    shutil.copyfile(VERIFY_SH, tests_dir / "verify.sh")
    os.chmod(tests_dir / "verify.sh", 0o755)

    (app_dir / "solver.py").write_text(agent_code, encoding="utf-8")

    # Oracle: prepare writes ONLY inputs (never expected answers); grade recomputes expected from --seed-stdin.
    (tests_dir / "oracle_eval.py").write_text(
        """
import argparse, hashlib, json, sys
from pathlib import Path

def _params(seed: str):
    h = hashlib.sha256(seed.encode("utf-8")).digest()
    a = 2 + (h[0] % 7)
    b = 3 + (h[1] % 11)
    xs = [1 + (h[i + 2] % 20) for i in range(5)]
    return a, b, xs

def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("prepare")
    sp.add_argument("--inputs-dir", required=True)
    sp.add_argument("--seed-stdin", action="store_true", required=True)
    sg = sub.add_parser("grade")
    sg.add_argument("--inputs-dir", required=True)
    sg.add_argument("--actual", required=True)
    sg.add_argument("--out", required=True)
    sg.add_argument("--seed-stdin", action="store_true", required=True)
    args = p.parse_args()
    seed = sys.stdin.readline().strip()
    assert seed, "missing seed on stdin"
    a, b, xs = _params(seed)
    if args.cmd == "prepare":
        # Data rule: write ONLY agent-facing inputs (never expected outputs!)
        (Path(args.inputs_dir) / "inputs.json").write_text(json.dumps({"a": a, "b": b, "xs": xs}), encoding="utf-8")
        return
    actual_p = Path(args.actual)
    if not actual_p.is_file():
        Path(args.out).write_text(json.dumps({"passed": False, "metrics": {"accuracy": 0.0}}), encoding="utf-8")
        return
    actual = json.loads(actual_p.read_text(encoding="utf-8"))
    expected = [a * x + b for x in xs]
    got = actual.get("ys")
    exact = isinstance(got, list) and got == expected
    score = 1.0 if exact else 0.0
    Path(args.out).write_text(json.dumps({"passed": exact, "metrics": {"accuracy": score}}), encoding="utf-8")

if __name__ == "__main__":
    main()
""".lstrip(),
        encoding="utf-8",
    )

    (hidden_dir / "__init__.py").write_text("", encoding="utf-8")
    (hidden_dir / "test_tier1.py").write_text(
        f"""
import json, os, sqlite3, unittest
from pathlib import Path
import solver

class Tier1Test(unittest.TestCase):
    def test_solve_and_write_scratch_db(self):
        in_dir = Path(os.environ["CAP_ORACLE_INPUTS"])
        # Confirm expected values are NOT on disk in oracle_inputs.
        raw = (in_dir / "inputs.json").read_text(encoding="utf-8")
        self.assertNotIn("expected", raw)
        # Confirm agent/test can write SQLite scratch files in /app even under 65534.
        db = Path("scratch_state.db")
        con = sqlite3.connect(str(db))
        con.execute("CREATE TABLE IF NOT EXISTS t(v INT)")
        con.execute("INSERT INTO t VALUES (1)")
        con.commit()
        con.close()
        self.assertTrue(db.is_file())
        data = json.loads(raw)
        ys = solver.transform(data["a"], data["b"], data["xs"])
        Path(os.environ["CAP_ORACLE_ACTUAL"]).write_text(json.dumps({{"ys": ys}}), encoding="utf-8")
{extra_test_code}
""".lstrip(),
        encoding="utf-8",
    )
    shutil.copytree(hidden_dir, app_dir / "tier1_verify")
    return root


def _write_tier2_task(root: Path, *, agent_code: str, taint_import: bool = False) -> Path:
    """Build a self-contained Tier-2 (`CAP_ORACLE_TIER=2`, `parent-process`) template task in `root`."""
    tests_dir = root / "tests"
    hidden_dir = tests_dir / "hidden" / "tier2_verify"
    app_dir = root / "app"
    logs_dir = root / "logs"
    for d in (hidden_dir, app_dir, logs_dir):
        d.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(RUN_TESTS_PY, tests_dir / "run_tests.py")
    shutil.copyfile(PROCESS_BOUNDARY_PY, tests_dir / "process_boundary.py")
    shutil.copyfile(VERIFY_SH, tests_dir / "verify.sh")
    os.chmod(tests_dir / "verify.sh", 0o755)

    (app_dir / "worker.py").write_text(agent_code, encoding="utf-8")

    (tests_dir / "oracle_eval.py").write_text(
        """
import argparse, hashlib, json, sys
from pathlib import Path

def _delay_ms(seed: str) -> float:
    h = hashlib.sha256(seed.encode("utf-8")).digest()
    return float(120 + (h[0] % 60))  # 120..179 ms seeded delay (well above Python startup)

def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("prepare")
    sp.add_argument("--inputs-dir", required=True)
    sp.add_argument("--seed-stdin", action="store_true", required=True)
    sg = sub.add_parser("grade")
    sg.add_argument("--inputs-dir", required=True)
    sg.add_argument("--actual", required=True)
    sg.add_argument("--out", required=True)
    sg.add_argument("--seed-stdin", action="store_true", required=True)
    args = p.parse_args()
    seed = sys.stdin.readline().strip()
    delay_ms = _delay_ms(seed)
    if args.cmd == "prepare":
        (Path(args.inputs_dir) / "spec.json").write_text(json.dumps({"delay_ms": delay_ms}), encoding="utf-8")
        return
    actual_p = Path(args.actual)
    if not actual_p.is_file():
        Path(args.out).write_text(json.dumps({"passed": False, "metrics": {"latency_ms": 999.0}}), encoding="utf-8")
        return
    actual = json.loads(actual_p.read_text(encoding="utf-8"))
    meas = float(actual.get("measured_ms", 999.0))
    # Two-sided band: must reflect real seeded delay (>= 0.7 * delay_ms) and finish promptly (<= delay_ms + 300ms).
    ok = actual.get("ok") is True and (delay_ms * 0.7 <= meas <= delay_ms + 300.0)
    Path(args.out).write_text(json.dumps({"passed": ok, "metrics": {"latency_ms": round(meas, 3)}}), encoding="utf-8")

if __name__ == "__main__":
    main()
""".lstrip(),
        encoding="utf-8",
    )

    (hidden_dir / "__init__.py").write_text("", encoding="utf-8")
    taint_line = "        import worker  # deliberate Tier-2 taint\n        _ = worker\n" if taint_import else ""
    (hidden_dir / "test_tier2.py").write_text(
        f"""
import json, os, sys, time, unittest
from pathlib import Path
import process_boundary as pb

class Tier2Test(unittest.TestCase):
    def test_measure_isolated_worker(self):
{taint_line}        spec = json.loads((Path(os.environ["CAP_ORACLE_INPUTS"]) / "spec.json").read_text(encoding="utf-8"))
        actual_path = Path(os.environ["CAP_ORACLE_ACTUAL"])
        with pb.IsolatedGraderSession(
            app_dir=Path.cwd(),
            actual_path=actual_path,
            logs_dir=Path(os.environ["CAP_LOGS"]),
            hidden_dir=Path(os.environ["CAP_HIDDEN"]),
        ) as sess:
            t0 = time.perf_counter()
            proc = sess.spawn(
                [sys.executable, "worker.py", str(spec["delay_ms"])],
                env={{"PATH": os.environ.get("PATH", "/usr/bin:/bin")}},
            )
            out, err = proc.communicate(timeout=10)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            sess.teardown(proc)
            sess.write_actuals({{"ok": proc.returncode == 0 and out.strip() == "DONE", "measured_ms": elapsed_ms}})
""".lstrip(),
        encoding="utf-8",
    )
    shutil.copytree(hidden_dir, app_dir / "tier2_verify")
    return root


def test_template_parity_between_from_pr_and_from_session():
    assert (FROM_PR / "tests" / "process_boundary.py").read_bytes() == PROCESS_BOUNDARY_PY.read_bytes()
    assert (FROM_PR / "tests" / "run_tests.py").read_bytes() == RUN_TESTS_PY.read_bytes()


def test_process_boundary_strips_both_cap_oracle_and_cap_eval_and_fails_closed_on_chmod_error(tmp_path, monkeypatch):
    pb = _load_pb()
    # Verifier lift note #1: sanitize_child_env strips BOTH CAP_ORACLE_* and CAP_EVAL_*.
    cleaned = pb.sanitize_child_env({
        "PATH": "/usr/bin",
        "CAP_ORACLE_ACTUAL": "/tmp/a",
        "CAP_ORACLE_INPUTS": "/tmp/i",
        "CAP_EVAL_SEED": "deadbeef",
        "CAP_EVAL_REPLAY": "1",
        "CAP_EVAL_CUSTOM": "secret",
        "KEEP_ME": "yes",
    })
    assert cleaned == {"PATH": "/usr/bin", "KEEP_ME": "yes"}

    # Verifier lift note #2: lock_dir_0700_root fails CLOSED on chmod OSError and refuses symlinks.
    real_dir = tmp_path / "logs"
    real_dir.mkdir()
    link_dir = tmp_path / "logs_link"
    link_dir.symlink_to(real_dir)
    with pytest.raises(RuntimeError, match="FAIL-CLOSED"):
        pb.lock_dir_0700_root(link_dir)

    def _boom_chmod(*args, **kwargs):
        raise PermissionError("simulated chmod failure")

    monkeypatch.setattr(os, "chmod", _boom_chmod)
    with pytest.raises(PermissionError, match="simulated chmod failure"):
        pb.lock_dir_0700_root(real_dir)


def test_cap_eval_seed_refused_unless_replay_and_always_refused_on_gated_run(tmp_path):
    """M17 MUST #3: CAP_EVAL_SEED fails closed unless CAP_EVAL_REPLAY=1, and always fails if CAP_GATED_RUN=1."""
    root = _write_tier1_task(tmp_path / "t_no_replay", agent_code="def transform(a, b, xs): return [a*x+b for x in xs]\n")
    out = root / "logs" / "results.json"
    env_base = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "CAP_HIDDEN": str(root / "tests" / "hidden")}

    # 1. CAP_EVAL_SEED alone (no CAP_EVAL_REPLAY=1) -> refused fail-closed, oracle untouched, no results written.
    p1 = subprocess.run(
        [sys.executable, "-I", str(root / "tests" / "run_tests.py"), "unittest", str(root / "app"), str(out), "tier1_verify.test_tier1"],
        env={**env_base, "CAP_EVAL_SEED": "0123456789abcdef"},
        capture_output=True,
        text=True,
    )
    assert p1.returncode != 0
    assert "CAP_EVAL_REPLAY=1" in (p1.stderr + p1.stdout)
    assert not out.exists()

    # 2. CAP_EVAL_SEED + CAP_EVAL_REPLAY=1 + CAP_GATED_RUN=1 -> STILL refused fail-closed!
    p2 = subprocess.run(
        [sys.executable, "-I", str(root / "tests" / "run_tests.py"), "unittest", str(root / "app"), str(out), "tier1_verify.test_tier1"],
        env={**env_base, "CAP_EVAL_SEED": "0123456789abcdef", "CAP_EVAL_REPLAY": "1", "CAP_GATED_RUN": "1"},
        capture_output=True,
        text=True,
    )
    assert p2.returncode != 0
    assert "CAP_GATED_RUN=1" in (p2.stderr + p2.stdout)
    assert not out.exists()

    # 3. CAP_EVAL_SEED + CAP_EVAL_REPLAY=1 (non-gated replay) -> accepted, logs source=replay AFTER grading.
    p3 = subprocess.run(
        [sys.executable, "-I", str(root / "tests" / "run_tests.py"), "unittest", str(root / "app"), str(out), "tier1_verify.test_tier1"],
        env={**env_base, "CAP_EVAL_SEED": "0123456789abcdef", "CAP_EVAL_REPLAY": "1"},
        capture_output=True,
        text=True,
    )
    assert p3.returncode == 0, p3.stderr + p3.stdout
    assert "verify: oracle off disk during run_suite" in p3.stdout
    assert "verify: seed=0123456789abcdef source=replay" in p3.stdout
    assert p3.stdout.index("verify: oracle off disk during run_suite") < p3.stdout.index("verify: seed=0123456789abcdef")
    assert not (root / "tests" / "oracle_eval.py").exists()
    res = json.loads(out.read_text(encoding="utf-8"))
    assert res["foreign"] == []
    assert res["outcomes"]["tier1_verify.test_tier1.Tier1Test.test_solve_and_write_scratch_db"] == "passed"
    assert json.loads((root / "logs" / "metric-values.json").read_text()) == {"accuracy": 1.0}
    assert json.loads((root / "logs" / "metric-provenance.json").read_text()) == {"accuracy": "oracle-recomputed"}


def test_tier1_bad_agent_fails_grade_and_verify_sh_enforces_runtime_provenance_and_threshold(tmp_path):
    """Tier 1 wrong agent fails oracle grade; verify.sh enforces metric-provenance.json + gating_threshold."""
    root = _write_tier1_task(tmp_path / "t_bad", agent_code="def transform(a, b, xs): return [0 for _ in xs]\n")
    out = root / "logs" / "results.json"
    p = subprocess.run(
        [sys.executable, "-I", str(root / "tests" / "run_tests.py"), "unittest", str(root / "app"), str(out), "tier1_verify.test_tier1"],
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "CAP_HIDDEN": str(root / "tests" / "hidden")},
        capture_output=True,
        text=True,
    )
    assert p.returncode == 0, p.stderr
    assert "source=csprng" in p.stdout
    res = json.loads(out.read_text(encoding="utf-8"))
    assert res["outcomes"].get("oracle.grade") == "failed"
    assert json.loads((root / "logs" / "metric-values.json").read_text()) == {"accuracy": 0.0}

    # Verify verify.sh inline scorer refuses missing/forged metric-provenance.json for gating collector metrics.
    inline_src = VERIFY_SH.read_text(encoding="utf-8").split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
    expected_p = tmp_path / "expected.json"
    expected_p.write_text(json.dumps({"tests": ["t.a"]}), encoding="utf-8")
    metrics_p = tmp_path / "metrics.json"
    metrics_p.write_text(
        json.dumps({
            "schema_version": 2,
            "metrics": {
                "latency_ms": {
                    "description": "p95 latency",
                    "kind": "gating",
                    "direction": "lower_is_better",
                    "range": [0.0, 500.0],
                    "source": "collector",
                    "provenance": "parent-process",
                    "gating_threshold": 100.0,
                }
            },
        }),
        encoding="utf-8",
    )

    def _score(val: float, prov: dict | None):
        sdir = tmp_path / f"score_{val}_{prov}"
        sdir.mkdir(exist_ok=True)
        rp = sdir / "res.json"
        rewp = sdir / "reward.json"
        rp.write_text(json.dumps({"outcomes": {"t.a": "passed"}, "foreign": []}), encoding="utf-8")
        (sdir / "metric-values.json").write_text(json.dumps({"latency_ms": val}), encoding="utf-8")
        if prov is not None:
            (sdir / "metric-provenance.json").write_text(json.dumps(prov), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, "-I", "-c", inline_src, str(rp), str(expected_p), str(rewp), str(metrics_p)],
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(rewp.read_text(encoding="utf-8")), proc.stdout

    # 1. Valid provenance + below threshold -> reward=1
    rew_ok, _ = _score(42.5, {"latency_ms": "parent-process"})
    assert rew_ok == {"reward": 1, "integrity": 1, "metric.latency_ms": 42.5}
    # 2. Valid provenance + misses threshold (120 > 100) -> reward=0
    rew_miss, out_miss = _score(120.0, {"latency_ms": "parent-process"})
    assert rew_miss["reward"] == 0 and "missed threshold" in out_miss
    # 3. Missing metric-provenance.json -> fail closed reward=0
    rew_noprov, out_noprov = _score(42.5, None)
    assert rew_noprov == {"reward": 0, "integrity": 1} and "missing runtime provenance" in out_noprov
    # 4. Mismatched provenance ('in-container' != 'parent-process') -> fail closed reward=0
    rew_badprov, out_badprov = _score(42.5, {"latency_ms": "in-container"})
    assert rew_badprov == {"reward": 0, "integrity": 1} and "provenance mismatch" in out_badprov


def test_tier2_isolated_worker_passes_good_and_fails_closed_on_tainted_import_and_clock_cheat(tmp_path):
    """Tier 2 (`CAP_ORACLE_TIER=2`): honest worker passes with provenance='parent-process';
    fast-liar (skipping sleep) fails two-sided band; tainted /app import in measuring process fails closed."""
    good_worker = (
        "import sys, time\n"
        "ms = float(sys.argv[1])\n"
        "time.sleep(ms / 1000.0)\n"
        "print('DONE')\n"
    )
    root_good = _write_tier2_task(tmp_path / "t2_good", agent_code=good_worker, taint_import=False)
    out_good = root_good / "logs" / "results.json"
    p_good = subprocess.run(
        [sys.executable, "-I", str(root_good / "tests" / "run_tests.py"), "unittest", str(root_good / "app"), str(out_good), "tier2_verify.test_tier2"],
        env={
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "CAP_ORACLE_TIER": "2",
            "CAP_HIDDEN": str(root_good / "tests" / "hidden"),
        },
        capture_output=True,
        text=True,
    )
    assert p_good.returncode == 0, p_good.stderr + p_good.stdout
    res_good = json.loads(out_good.read_text(encoding="utf-8"))
    assert res_good["foreign"] == []
    assert res_good["outcomes"].get("oracle.grade") != "failed"
    assert json.loads((root_good / "logs" / "metric-provenance.json").read_text()) == {"latency_ms": "parent-process"}

    # Clock-patch / fake-fast worker (skips sleep) -> fails two-sided seeded delay band!
    liar_worker = "print('DONE')\n"
    root_liar = _write_tier2_task(tmp_path / "t2_liar", agent_code=liar_worker, taint_import=False)
    out_liar = root_liar / "logs" / "results.json"
    p_liar = subprocess.run(
        [sys.executable, "-I", str(root_liar / "tests" / "run_tests.py"), "unittest", str(root_liar / "app"), str(out_liar), "tier2_verify.test_tier2"],
        env={
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "CAP_ORACLE_TIER": "2",
            "CAP_HIDDEN": str(root_liar / "tests" / "hidden"),
        },
        capture_output=True,
        text=True,
    )
    assert p_liar.returncode == 0, p_liar.stderr
    res_liar = json.loads(out_liar.read_text(encoding="utf-8"))
    assert res_liar["outcomes"].get("oracle.grade") == "failed"

    # Tainted Tier-2 test that imports `/app/worker.py` into the measuring process -> fails closed (`tier2_tainted`)!
    root_taint = _write_tier2_task(tmp_path / "t2_taint", agent_code="VALUE = 1\n", taint_import=True)
    out_taint = root_taint / "logs" / "results.json"
    p_taint = subprocess.run(
        [sys.executable, "-I", str(root_taint / "tests" / "run_tests.py"), "unittest", str(root_taint / "app"), str(out_taint), "tier2_verify.test_tier2"],
        env={
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "CAP_ORACLE_TIER": "2",
            "CAP_HIDDEN": str(root_taint / "tests" / "hidden"),
        },
        capture_output=True,
        text=True,
    )
    assert p_taint.returncode == 0, p_taint.stderr
    res_taint = json.loads(out_taint.read_text(encoding="utf-8"))
    assert any("tier2_tainted" in str(x) for x in res_taint["foreign"]), res_taint
    assert res_taint["outcomes"] == {}


def test_scan_uploaded_task_accepts_v1_and_a1a_legacy_template_digests(tmp_path, monkeypatch):
    """Pin that BOTH v1 and A1a (d513c193) from-session templates pass scan_uploaded_task
    via LEGACY_TEMPLATE_PARITY_SHA256, while tampered template bytes fail closed (kills M12)."""
    import hashlib
    from cap_harbor import benchmark_gen

    v1_verify_sha = "545c83b3397e8a72a0f94f972f17d2a2ec2786c2bb8f1e8ca91f7e356f2e8d9d"
    v1_run_sha = "5b47bab74c42edf1d67f80bb3bf3c5e137fdb0627cf80d92cbf803f7e194822d"
    a1a_verify_sha = "96ff065e99d35f950b5acdac7c6b7e53c06fb2599f5ecb8caf94108f228677f2"
    a1a_run_sha = "bf64c4193dfde331c0dbde8c93058f3d747c7d1eab946fe7cf69d5a0d46784a7"

    assert v1_verify_sha in benchmark_gen.LEGACY_TEMPLATE_PARITY_SHA256["tests/verify.sh"]
    assert a1a_verify_sha in benchmark_gen.LEGACY_TEMPLATE_PARITY_SHA256["tests/verify.sh"]
    assert v1_run_sha in benchmark_gen.LEGACY_TEMPLATE_PARITY_SHA256["tests/run_tests.py"]
    assert a1a_run_sha in benchmark_gen.LEGACY_TEMPLATE_PARITY_SHA256["tests/run_tests.py"]

    def _make_from_session_task(dst: Path, verify_bytes: bytes, run_bytes: bytes) -> Path:
        (dst / "environment" / "base").mkdir(parents=True, exist_ok=True)
        (dst / "solution").mkdir(parents=True, exist_ok=True)
        (dst / "tests" / "hidden" / "calc_verify").mkdir(parents=True, exist_ok=True)
        (dst / "task.toml").write_text(
            (FROM_SESSION / "task.toml").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        (dst / "instruction.md").write_text("Fix add(a, b) in calc.py.\n", encoding="utf-8")
        (dst / "environment" / "Dockerfile").write_text(
            "FROM ubuntu:24.04\nWORKDIR /app\nCOPY base/ /opt/cap-base/\n"
            "RUN cp -a /opt/cap-base/. /app/ && (cd /opt/cap-base && find . -type f | sort | xargs sha256sum > /opt/cap-base.sha256)\n",
            encoding="utf-8",
        )
        (dst / "environment" / "base" / "calc.py").write_text("def add(a, b):\n    return a - b\n", encoding="utf-8")
        (dst / "solution" / "solve.sh").write_text(
            '#!/bin/bash\nset -euo pipefail\ncd "${CAP_APP:-/app}"\nprintf \'def add(a, b): return a + b\\n\' > calc.py\n',
            encoding="utf-8",
        )
        (dst / "tests" / "test.sh").write_text(
            '#!/bin/bash\nexport CAP_LANGUAGE="python"\nexport CAP_TEST_RUNNER="unittest"\n'
            'export CAP_IMPORT_ROOTS="."\nexport CAP_TESTS="calc_verify.test_calc"\n'
            'exec bash "$(dirname "$0")/verify.sh"\n',
            encoding="utf-8",
        )
        (dst / "tests" / "expected_tests.json").write_text(
            json.dumps({"tests": ["calc_verify.test_calc.TestCalc.test_add"]}) + "\n",
            encoding="utf-8",
        )
        (dst / "tests" / "hidden" / "calc_verify" / "__init__.py").write_text("", encoding="utf-8")
        (dst / "tests" / "hidden" / "calc_verify" / "test_calc.py").write_text(
            "import unittest\nimport calc\nclass TestCalc(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(calc.add(2, 3), 5)\n",
            encoding="utf-8",
        )
        (dst / "tests" / "verify.sh").write_bytes(verify_bytes)
        (dst / "tests" / "run_tests.py").write_bytes(run_bytes)
        return dst

    # 1. Current A1b template passes scan_uploaded_task cleanly.
    cur_task = _make_from_session_task(tmp_path / "cur_a1b", VERIFY_SH.read_bytes(), RUN_TESTS_PY.read_bytes())
    assert benchmark_gen.scan_uploaded_task(cur_task, FROM_SESSION, code_dir=HARBOR_ROOT) == []

    # 2. Legacy A1a and v1 digests pass scan_uploaded_task cleanly; unknown tampered bytes fail closed.
    sentinel_digests = {
        b"# frozen legacy v1 verify.sh\n": v1_verify_sha,
        b"# frozen legacy v1 run_tests.py\n": v1_run_sha,
        b"# frozen legacy a1a verify.sh\n": a1a_verify_sha,
        b"# frozen legacy a1a run_tests.py\n": a1a_run_sha,
    }
    orig_sha256 = hashlib.sha256

    class _StubHash:
        def __init__(self, digest: str) -> None:
            self._digest = digest

        def hexdigest(self) -> str:
            return self._digest

    def _patched_sha256(data: bytes = b"", *args, **kwargs):
        if data in sentinel_digests:
            return _StubHash(sentinel_digests[data])
        return orig_sha256(data, *args, **kwargs)

    monkeypatch.setattr(benchmark_gen.hashlib, "sha256", _patched_sha256)

    a1a_task = _make_from_session_task(
        tmp_path / "legacy_a1a",
        b"# frozen legacy a1a verify.sh\n",
        b"# frozen legacy a1a run_tests.py\n",
    )
    assert benchmark_gen.scan_uploaded_task(a1a_task, FROM_SESSION, code_dir=HARBOR_ROOT) == []

    v1_task = _make_from_session_task(
        tmp_path / "legacy_v1",
        b"# frozen legacy v1 verify.sh\n",
        b"# frozen legacy v1 run_tests.py\n",
    )
    assert benchmark_gen.scan_uploaded_task(v1_task, FROM_SESSION, code_dir=HARBOR_ROOT) == []

    tampered_task = _make_from_session_task(
        tmp_path / "tampered",
        b"# tampered verify.sh\n",
        b"# tampered run_tests.py\n",
    )
    tampered_issues = benchmark_gen.scan_uploaded_task(tampered_task, FROM_SESSION, code_dir=HARBOR_ROOT)
    assert any("tests/verify.sh does not match template byte-for-byte" in i for i in tampered_issues), tampered_issues
    assert any("tests/run_tests.py does not match template byte-for-byte" in i for i in tampered_issues), tampered_issues

