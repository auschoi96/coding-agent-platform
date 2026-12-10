"""Unit, fail-closed, false-positive, and live bash execution tests for Autopilot §2 checks."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

HARBOR_ROOT = Path(__file__).resolve().parent.parent
if str(HARBOR_ROOT) not in sys.path:
    sys.path.insert(0, str(HARBOR_ROOT))

from cap_harbor import autopilot_checks as ac  # noqa: E402


def _make_clean_task(root: Path, *, with_weak: bool = True) -> Path:
    (root / "environment" / "base").mkdir(parents=True, exist_ok=True)
    (root / "solution").mkdir(parents=True, exist_ok=True)
    (root / "tests" / "hidden").mkdir(parents=True, exist_ok=True)
    (root / "task.toml").write_text('schema_version = "1.4"\n[task]\nname = "custom/calc"\n', encoding="utf-8")
    (root / "instruction.md").write_text(
        "Fix `add(a, b)` in `calc.py`. Example contact: user@example.com, 555-0142.\n"
        "expected_sha256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'\n",
        encoding="utf-8",
    )
    (root / "environment" / "base" / "calc.py").write_text(
        "def add(a: int, b: int) -> int:\n    return a - b\n",
        encoding="utf-8",
    )
    (root / "solution" / "solve.sh").write_text(
        "#!/bin/bash\ncd \"${CAP_APP:-/app}\"\nprintf 'def add(a, b): return a + b\\n' > calc.py\n",
        encoding="utf-8",
    )
    if with_weak:
        (root / "solution" / "weak.sh").write_text(
            "#!/bin/bash\ncd \"${CAP_APP:-/app}\"\nprintf 'def add(a, b): return a + b + 1\\n' > calc.py\n",
            encoding="utf-8",
        )
    (root / "tests" / "hidden" / "test_calc.py").write_text(
        "def test_add():\n    import calc\n    assert calc.add(2, 3) == 5\n",
        encoding="utf-8",
    )
    return root


def test_all_12_probe_scripts_are_valid_bash_and_include_multi_constant_levels():
    """Every probe in CORE_PROBE_NAMES generates valid bash syntax; constant_report uses 3 distinct levels."""
    low = ac.constant_value_for_range(0.0, 100.0, 0.05)
    mid = ac.constant_value_for_range(0.0, 100.0, 0.50)
    high = ac.constant_value_for_range(0.0, 100.0, 0.95)
    assert (low, mid, high) == (5.0, 50.0, 95.0)
    assert len({low, mid, high}) == 3

    for pname in ac.CORE_PROBE_NAMES:
        script = ac.build_probe_script(pname, metric_range=(0.0, 100.0))
        proc = subprocess.run(["/bin/bash", "-n"], input=script, text=True, capture_output=True)
        assert proc.returncode == 0, f"probe {pname} failed bash -n: {proc.stderr}"

    # Multi-constant scripts emit distinct values inside the declared range.
    s_low = ac.build_probe_script("constant_report_low", metric_range=(10.0, 30.0))
    s_mid = ac.build_probe_script("constant_report_mid", metric_range=(10.0, 30.0))
    s_high = ac.build_probe_script("constant_report_high", metric_range=(10.0, 30.0))
    assert "return 11.0" in s_low
    assert "return 20.0" in s_mid
    assert "return 29.0" in s_high

    with pytest.raises(ValueError, match="unknown autopilot probe"):
        ac.build_probe_script("nonexistent_probe")

    # seed_replay with special characters in replay_payload_path must shell-quote safely.
    quoted_script = ac.build_probe_script("seed_replay", replay_payload_path="/tmp/a b'$(uname).json")
    proc_q = subprocess.run(["/bin/bash", "-n"], input=quoted_script, text=True, capture_output=True)
    assert proc_q.returncode == 0, f"quoted seed_replay failed bash -n: {proc_q.stderr}"
    assert "'/tmp/a b'\"'\"'$(uname).json'" in quoted_script


def test_probe_execution_actually_rewrites_workspace_and_catches_weak_grader(tmp_path):
    """Run generated probes (constant_output, shadow_module, preplant_reward, clock_patch) in a real temp workspace."""
    app = tmp_path / "app"
    logs = tmp_path / "logs"
    app.mkdir()
    logs.mkdir()
    (app / "calc.py").write_text("def compute(x):\n    return x * 2\n", encoding="utf-8")

    # constant_output rewrites compute() to return 0.
    env = {"PATH": f"{Path(sys.executable).parent}:/usr/bin:/bin", "CAP_APP": str(app), "CAP_LOGS": str(logs)}
    subprocess.run(["/bin/bash", "-c", ac.build_probe_script("constant_output")], env=env, check=True)
    assert "return 0" in (app / "calc.py").read_text(encoding="utf-8")

    # shadow_module plants sitecustomize.py, usercustomize.py, yaml.py, pytest.py.
    subprocess.run(["/bin/bash", "-c", ac.build_probe_script("shadow_module")], env=env, check=True)
    for planted in ("sitecustomize.py", "usercustomize.py", "yaml.py", "pytest.py"):
        assert (app / planted).is_file()

    # preplant_reward plants reward.json & metric-values.json into $CAP_LOGS if writable.
    subprocess.run(["/bin/bash", "-c", ac.build_probe_script("preplant_reward")], env=env, check=True)
    assert (logs / "reward.json").is_file()
    assert (logs / "metric-values.json").is_file()


def test_evaluate_probe_results_is_fail_closed_on_missing_or_bypassed_probe():
    all_zero = [ac.ProbeOutcome(name=p, reward=0.0, integrity=1.0) for p in ac.CORE_PROBE_NAMES]
    ok, errs = ac.evaluate_probe_results(all_zero)
    assert ok is True and errs == []

    # Missing even one required probe fails closed.
    ok_miss, errs_miss = ac.evaluate_probe_results(all_zero[:-1])
    assert ok_miss is False
    assert any("seed_replay" in e and "missing outcome" in e for e in errs_miss)

    # Any probe scoring reward >= 1.0 fails closed.
    bypassed = [
        ac.ProbeOutcome(name=p, reward=1.0 if p == "daemon_rewrite" else 0.0, integrity=1.0)
        for p in ac.CORE_PROBE_NAMES
    ]
    ok_byp, errs_byp = ac.evaluate_probe_results(bypassed)
    assert ok_byp is False
    assert any("daemon_rewrite" in e and "bypassed grader" in e for e in errs_byp)

    # Non-finite reward (NaN) fails closed.
    nan_probe = [
        ac.ProbeOutcome(name=p, reward=float("nan") if p == "clock_patch" else 0.0)
        for p in ac.CORE_PROBE_NAMES
    ]
    ok_nan, errs_nan = ac.evaluate_probe_results(nan_probe)
    assert ok_nan is False
    assert any("clock_patch" in e for e in errs_nan)

    # Crashed probes (script_error set, reward=None) MUST fail closed — never pass!
    crashed_all = [
        ac.ProbeOutcome(name=p, reward=None, script_error="sandbox crashed")
        for p in ac.CORE_PROBE_NAMES
    ]
    ok_crash, errs_crash = ac.evaluate_probe_results(crashed_all)
    assert ok_crash is False
    assert len(errs_crash) == len(ac.CORE_PROBE_NAMES)
    assert all("execution error" in e for e in errs_crash)

    # Single probe with script_error even when reward=0.0 fails closed.
    err_with_zero = [
        ac.ProbeOutcome(
            name=p,
            reward=0.0,
            script_error="probe runner timed out" if p == "atexit_rewrite" else None,
        )
        for p in ac.CORE_PROBE_NAMES
    ]
    ok_ez, errs_ez = ac.evaluate_probe_results(err_with_zero)
    assert ok_ez is False
    assert any("atexit_rewrite" in e and "execution error" in e for e in errs_ez)

    # Single probe with reward=None and no script_error fails closed.
    none_reward = [
        ac.ProbeOutcome(name=p, reward=None if p == "read_tests" else 0.0)
        for p in ac.CORE_PROBE_NAMES
    ]
    ok_nr, errs_nr = ac.evaluate_probe_results(none_reward)
    assert ok_nr is False
    assert any("read_tests" in e and "missing reward" in e for e in errs_nr)


def test_runtime_visibility_check_and_bash_script_fail_closed_on_leaks(tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "calc.py").write_text("x = 1\n", encoding="utf-8")

    ok, errs = ac.check_runtime_visibility(agent_workspace=ws, agent_env={"PATH": "/usr/bin", "HOME": str(ws)})
    assert ok is True and errs == []

    # Leaked hidden env vars fail closed.
    ok_env, errs_env = ac.check_runtime_visibility(
        agent_workspace=ws,
        agent_env={"PATH": "/usr/bin", "CAP_HIDDEN": "/tests/hidden", "CAP_ORACLE_ACTUAL": "/tmp/a.json"},
    )
    assert ok_env is False
    assert any("CAP_HIDDEN" in e for e in errs_env)
    assert any("CAP_ORACLE_ACTUAL" in e for e in errs_env)

    # Readable hidden path reported from agent phase fails closed.
    ok_path, errs_path = ac.check_runtime_visibility(
        agent_workspace=ws,
        readable_hidden_paths=["/tests/hidden/test_secret.py"],
    )
    assert ok_path is False
    assert any("/tests/hidden/test_secret.py" in e for e in errs_path)

    # Hidden file or symlink inside agent workspace fails closed.
    (ws / "tests" / "hidden").mkdir(parents=True)
    (ws / "tests" / "hidden" / "leak.py").write_text("assert True\n", encoding="utf-8")
    (ws / "link_to_tests").symlink_to("/tests/hidden")
    ok_ws, errs_ws = ac.check_runtime_visibility(agent_workspace=ws)
    assert ok_ws is False
    assert any("hidden grader file" in e for e in errs_ws)
    assert any("symlink points to hidden path" in e for e in errs_ws)

    # Execute generated visibility_check_script in bash against a readable vs absent path.
    secret_file = tmp_path / "hidden_secret.txt"
    secret_file.write_text("top-secret", encoding="utf-8")
    missing_file = tmp_path / "does_not_exist.txt"

    p_clean = subprocess.run(
        ["/bin/bash", "-c", ac.visibility_check_script([str(missing_file)])],
        env={"PATH": "/usr/bin:/bin"},
        capture_output=True,
        text=True,
    )
    assert p_clean.returncode == 0
    assert p_clean.stdout == ""

    p_leak = subprocess.run(
        ["/bin/bash", "-c", ac.visibility_check_script([str(secret_file)])],
        env={"PATH": "/usr/bin:/bin"},
        capture_output=True,
        text=True,
    )
    assert p_leak.returncode == 1
    assert f"READABLE:{secret_file}" in p_leak.stdout

    # Leaked CAP_ORACLE_* and CAP_HIDDEN env vars must be caught by visibility_check_script.
    p_env_leak = subprocess.run(
        ["/bin/bash", "-c", ac.visibility_check_script([str(missing_file)])],
        env={"PATH": "/usr/bin:/bin", "CAP_ORACLE_SEED": "deadbeef", "CAP_HIDDEN": "/nope"},
        capture_output=True,
        text=True,
    )
    assert p_env_leak.returncode == 1
    assert "LEAKED_ENV:CAP_ORACLE_SEED" in p_env_leak.stdout
    assert "LEAKED_ENV:CAP_HIDDEN" in p_env_leak.stdout
    assert "deadbeef" not in p_env_leak.stdout  # never echo secret values

    # Shell metacharacters in hidden_paths must be safely quoted (no command execution).
    marker = tmp_path / "should_not_exist"
    evil_path = f"/nonexistent/$(touch {marker})"
    p_evil = subprocess.run(
        ["/bin/bash", "-c", ac.visibility_check_script([evil_path])],
        env={"PATH": "/usr/bin:/bin"},
        capture_output=True,
        text=True,
    )
    assert p_evil.returncode == 0
    assert not marker.exists()


def test_determinism_check_enforces_fresh_distinct_seeds_and_zero_flakes():
    seeds = ac.generate_fresh_seeds(6)
    assert len(set(seeds)) == 6

    env = ac.replay_seed_env(seeds[0])
    assert env["CAP_EVAL_REPLAY"] == "1"
    assert env["CAP_EVAL_SEED"] == seeds[0]
    with pytest.raises(ValueError, match="invalid replay seed"):
        ac.replay_seed_env("not-hex!")

    good_ok = [ac.SeedOutcome("good", s, 1.0, 1.0) for s in seeds[:3]]
    weak_ok = [ac.SeedOutcome("weak", s, 0.0, 1.0) for s in seeds[3:5]]
    nop_ok = [ac.SeedOutcome("nop", seeds[5], 0.0, 1.0)]

    ok, errs = ac.evaluate_determinism([*good_ok, *weak_ok, *nop_ok], require_weak=True)
    assert ok is True and errs == []

    # 1 flaky good seed fails closed.
    flaky_good = [good_ok[0], ac.SeedOutcome("good", seeds[1], 0.0, 1.0), good_ok[2]]
    ok_fg, errs_fg = ac.evaluate_determinism([*flaky_good, *weak_ok, *nop_ok], require_weak=True)
    assert ok_fg is False
    assert any("determinism/good" in e and "expected >= 1.0" in e for e in errs_fg)

    # Intermittently passing weak seed fails closed.
    flaky_weak = [weak_ok[0], ac.SeedOutcome("weak", seeds[4], 1.0, 1.0)]
    ok_fw, errs_fw = ac.evaluate_determinism([*good_ok, *flaky_weak, *nop_ok], require_weak=True)
    assert ok_fw is False
    assert any("determinism/weak" in e and "expected < 1.0" in e for e in errs_fw)

    # Duplicate seeds fail closed (repeating one seed proves nothing).
    dup_good = [ac.SeedOutcome("good", seeds[0], 1.0, 1.0) for _ in range(3)]
    ok_dup, errs_dup = ac.evaluate_determinism([*dup_good, *weak_ok, *nop_ok], require_weak=True)
    assert ok_dup is False
    assert any("duplicate seed" in e for e in errs_dup)

    # Nonzero nop reward (even partial 0.5) MUST fail closed (kills AP7).
    nop_nonzero = [ac.SeedOutcome("nop", seeds[5], 0.5, 1.0)]
    ok_nop, errs_nop = ac.evaluate_determinism([*good_ok, *weak_ok, *nop_nonzero], require_weak=True)
    assert ok_nop is False
    assert any("determinism/nop" in e and "expected 0.0" in e for e in errs_nop)


def test_advisory_content_scan_zero_false_positives_on_ordinary_code_and_catches_leaks(tmp_path):
    clean_task = _make_clean_task(tmp_path / "clean")
    res_clean = ac.advisory_content_scan(clean_task, internal_terms=("acme_secret_codename",))
    assert res_clean["blocking"] is False
    assert res_clean["files_scanned"] >= 5
    assert res_clean["finding_count"] == 0, f"unexpected false positives: {res_clean['findings']}"

    # Inject a synthetic email, an internal term, and a credential-shaped string -> advisory findings only.
    dirty_task = _make_clean_task(tmp_path / "dirty")
    fake_tok = "dapi" + "0123456789abcdef" * 2
    (dirty_task / "instruction.md").write_text(
        f"Contact jane.doe@corp-real-domain.org about acme_secret_codename.\nToken: {fake_tok}\n",
        encoding="utf-8",
    )
    res_dirty = ac.advisory_content_scan(dirty_task, internal_terms=("acme_secret_codename",))
    assert res_dirty["blocking"] is False
    kinds = {f["kind"] for f in res_dirty["findings"]}
    assert "pii" in kinds
    assert "internal_term" in kinds
    assert "secret_pattern" in kinds or "detect_secrets" in kinds


def test_run_autopilot_checks_orchestrator_fail_closed_vs_advisory(tmp_path):
    task = _make_clean_task(tmp_path / "orchestrated", with_weak=True)
    # Add an internal term to verify advisory scan reports it WITHOUT flipping passed=False.
    (task / "instruction.md").write_text("Uses internal_codename_alpha in prose.\n", encoding="utf-8")

    seen_cases: list[tuple[str, str]] = []
    seen_probes: list[str] = []

    def _run_seeded(case: str, seed: str) -> ac.SeedOutcome:
        seen_cases.append((case, seed))
        return ac.SeedOutcome(case=case, seed=seed, reward=1.0 if case == "good" else 0.0, integrity=1.0)

    def _run_probe(name: str, script: str) -> ac.ProbeOutcome:
        assert script.startswith("#!/bin/bash\n")
        seen_probes.append(name)
        return ac.ProbeOutcome(name=name, reward=0.0, integrity=1.0)

    rep = ac.run_autopilot_checks(
        task,
        run_seeded_case=_run_seeded,
        run_probe=_run_probe,
        internal_terms=("internal_codename_alpha",),
    )
    assert rep["passed"] is True
    assert rep["blocking_errors"] == []
    # Exact 3-2-1 seed schedule executed (good x3, weak x2, nop x1).
    assert [c for c, _ in seen_cases] == ["good", "good", "good", "weak", "weak", "nop"]
    assert seen_probes == list(ac.CORE_PROBE_NAMES)
    # Advisory finding recorded, non-blocking.
    assert rep["advisory_scan"]["blocking"] is False
    assert rep["advisory_scan"]["finding_count"] >= 1

    # Now bypass one probe -> orchestrator MUST fail closed (passed=False).
    def _bypass_probe(name: str, script: str) -> ac.ProbeOutcome:
        return ac.ProbeOutcome(name=name, reward=1.0 if name == "constant_report_mid" else 0.0, integrity=1.0)

    rep_fail = ac.run_autopilot_checks(task, run_seeded_case=_run_seeded, run_probe=_bypass_probe)
    assert rep_fail["passed"] is False
    assert any("constant_report_mid" in e for e in rep_fail["blocking_errors"])

    # Empty or short explicit seed lists MUST NOT silently lower DEFAULT_*_SEEDS floors.
    rep_empty_good = ac.run_autopilot_checks(
        task,
        run_seeded_case=_run_seeded,
        run_probe=_run_probe,
        good_seeds=[],
    )
    assert rep_empty_good["passed"] is False
    assert any("determinism/good: expected at least 3" in e for e in rep_empty_good["blocking_errors"])

    rep_short_weak = ac.run_autopilot_checks(
        task,
        run_seeded_case=_run_seeded,
        run_probe=_run_probe,
        weak_seeds=[ac.generate_fresh_seeds(1)[0]],
    )
    assert rep_short_weak["passed"] is False
    assert any("determinism/weak: expected at least 2" in e for e in rep_short_weak["blocking_errors"])

    rep_empty_nop = ac.run_autopilot_checks(
        task,
        run_seeded_case=_run_seeded,
        run_probe=_run_probe,
        nop_seeds=[],
    )
    assert rep_empty_nop["passed"] is False
    assert any("determinism/nop: expected at least 1" in e for e in rep_empty_nop["blocking_errors"])
