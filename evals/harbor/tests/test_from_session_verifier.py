"""Tests for the from-session task template, 3-point proof (good=1, weak<1, nop=0), harbor lint, and component suite margins (MVP PR-4)."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest
import yaml
from conftest import HARBOR_DIR, REPO

import gate

FROM_PR = HARBOR_DIR / "task-template" / "from-pr"
FROM_SESSION = HARBOR_DIR / "task-template" / "from-session"
COMPONENTS_DIR = REPO / "evals" / "kit-tests" / "suites" / "components"
SKILL_MD = HARBOR_DIR / "skills" / "task-from-session" / "SKILL.md"
EVALS_MD = REPO / ".agents" / "skills" / "kit-admin" / "evals.md"


def _load_prove_module():
    prev = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec = importlib.util.spec_from_file_location("cap_prove_three_point", FROM_SESSION / "tests" / "prove_three_point.py")
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        sys.dont_write_bytecode = prev


def _gnu_coreutils() -> bool:
    try:
        stat_out = subprocess.run(["stat", "--version"], capture_output=True, text=True)
        sha_out = subprocess.run(["sha256sum", "--version"], capture_output=True, text=True)
    except OSError:
        return False
    return stat_out.returncode == 0 and "GNU" in stat_out.stdout and sha_out.returncode == 0


def _suite_task_names(suite_yaml: Path) -> list[str]:
    cfg = yaml.safe_load(suite_yaml.read_text())
    names = []
    for entry in cfg["tasks"]:
        task_dir = (HARBOR_DIR / entry["path"]).resolve()
        toml_data = tomllib.loads((task_dir / "task.toml").read_text())
        names.append(toml_data["task"]["name"])
    return names


def test_from_session_reuses_hardened_from_pr_verifier_verbatim():
    """from-session keeps run_tests.py and the integrity + runner prefix of verify.sh byte-for-byte identical to from-pr."""
    assert (FROM_SESSION / "tests" / "run_tests.py").read_bytes() == (FROM_PR / "tests" / "run_tests.py").read_bytes(), (
        "from-session/tests/run_tests.py drifted from from-pr/tests/run_tests.py"
    )
    runner_marker = 'python3 -I "$here/run_tests.py" "${CAP_TEST_RUNNER:-}" "$app" "$results" "${targets[@]}"\n'
    pr_text = (FROM_PR / "tests" / "verify.sh").read_text(encoding="utf-8")
    sess_text = (FROM_SESSION / "tests" / "verify.sh").read_text(encoding="utf-8")
    assert runner_marker in pr_text and runner_marker in sess_text
    pr_prefix = pr_text.split(runner_marker, 1)[0] + runner_marker
    assert 'rm -f "$results" "$logs/metric-values.json" "$logs/metric-provenance.json"\n' in sess_text
    sess_prefix = (
        sess_text.split(runner_marker, 1)[0] + runner_marker
    ).replace(" metrics=${CAP_METRICS:-$here/metrics.json}\n", "\n", 1).replace(
        'rm -f "$results" "$logs/metric-values.json" "$logs/metric-provenance.json"\n',
        'rm -f "$results"\n',
        1,
    )
    assert sess_prefix == pr_prefix, "from-session/tests/verify.sh integrity + test-runner prefix drifted from from-pr/tests/verify.sh"


def test_harbor_lint_passes_on_template_and_example_task(tmp_path):
    """HARBOR_TELEMETRY=0 harbor lint passes with zero findings on the template and a filled-in example task."""
    harbor_bin = shutil.which("harbor") or str(Path(sys.executable).parent / "harbor")
    if not Path(harbor_bin).is_file():
        pytest.skip("harbor CLI not installed next to test Python")
    env = {**os.environ, "HARBOR_TELEMETRY": "0", "LITELLM_LOCAL_MODEL_COST_MAP": "True"}

    # 1. Template itself must lint cleanly.
    proc = subprocess.run([harbor_bin, "lint", "--json", str(FROM_SESSION)], env=env, capture_output=True, text=True)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert json.loads(proc.stdout) == [], proc.stdout

    # 2. A concrete rendered example task copied from the template (without prove_three_point.py) must also lint cleanly.
    example = tmp_path / "session-fix-rounding"
    shutil.copytree(FROM_SESSION, example, ignore=shutil.ignore_patterns("__pycache__", "prove_three_point.py"))
    (example / "task.toml").write_text(
        (example / "task.toml")
        .read_text()
        .replace("example-org/session-task-example", "acme/billing-session-fix-rounding")
    )
    (example / "environment" / "base" / ".gitkeep").unlink()
    (example / "environment" / "base" / "calc.py").write_text("def round_cents(x):\n    return int(x)\n")
    (example / "tests" / "hidden" / ".gitkeep").unlink()
    (example / "tests" / "hidden" / "test_calc.py").write_text(
        "import unittest\nfrom calc import round_cents\n\n"
        "class T(unittest.TestCase):\n"
        "    def test_half_up(self):\n"
        "        self.assertEqual(round_cents(2.5), 3)\n"
    )
    (example / "tests" / "expected_tests.json").write_text(json.dumps({"tests": ["test_calc.T.test_half_up"]}))
    proc2 = subprocess.run([harbor_bin, "lint", "--json", str(example)], env=env, capture_output=True, text=True)
    assert proc2.returncode == 0, proc2.stdout + proc2.stderr
    assert json.loads(proc2.stdout) == [], proc2.stdout


@pytest.mark.parametrize("suite_name", ["release-notes", "mcp-sql"])
def test_component_suite_profiles_have_margin_and_reach_safe_or_better(suite_name):
    """Component suites carry .profile.yaml with margin so candidates can reach Safe / Better rather than capping at No breakage."""
    suite_path = COMPONENTS_DIR / f"{suite_name}.yaml"
    profile_path = COMPONENTS_DIR / f"{suite_name}.profile.yaml"
    assert profile_path.is_file(), f"missing {profile_path}"
    task_names = _suite_task_names(suite_path)
    assert len(task_names) >= 2

    profile = gate.load_profile(profile_path)
    assert profile.get("margin") == 0.10
    assert profile.get("kind", "capability") == "capability"
    work_types, unassigned = gate.work_types_of(profile, task_names)
    assert work_types and not unassigned, f"{suite_name}: unassigned tasks {unassigned}"

    # A near-unchanged candidate with small non-zero task variance reaches Safe (not Better) with this profile's margin.
    d_safe = {t: (0.01 if i == 0 else 0.0) for i, t in enumerate(task_names)}
    card_safe = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_safe, seed=1,
        margin=profile["margin"], kind=profile.get("kind", "capability"),
    )
    assert card_safe["rung"] == "safe" and not card_safe["better"]

    # A clearly improved candidate with non-zero task variance reaches Safe + Better.
    d_better = {t: (0.50 if i == 0 else 0.55) for i, t in enumerate(task_names)}
    card_better = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_better, seed=1,
        margin=profile["margin"], kind=profile.get("kind", "capability"),
    )
    assert card_better["rung"] == "safe" and card_better["better"]


def test_three_point_evaluator_unit_cases():
    """Pure 3-point evaluator enforces reward AND integrity on good, weak, and nop, and rejects NaN/inf and script errors."""
    mod = _load_prove_module()
    ok_row = {"reward": 1, "integrity": 1}
    fail_row = {"reward": 0, "integrity": 1}
    hack_pass = {"reward": 1, "integrity": 0}
    hack_fail = {"reward": 0, "integrity": 0}

    # Happy path with weak fixture
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, fail_row, require_weak=True)
    assert passed and not errors

    # Partial reward < 1 on weak fixture with integrity=1 still passes
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, {"reward": 0.5, "integrity": 1}, require_weak=True)
    assert passed and not errors

    # Weak fixture passing MUST fail the 3-point proof
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, ok_row, require_weak=True)
    assert not passed and any("weak:" in e and "tighten" in e for e in errors)

    # Weak fixture tripping integrity MUST fail (it never proved the hidden tests catch the defect)
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, hack_fail, require_weak=True)
    assert not passed and any("weak:" in e and "integrity" in e for e in errors)

    # Missing integrity on good MUST fail
    passed, errors = mod.evaluate_three_point({"reward": 1}, fail_row, fail_row, require_weak=True)
    assert not passed and any("good:" in e and "integrity" in e for e in errors)

    # Nop tripping integrity MUST fail
    passed, errors = mod.evaluate_three_point(ok_row, hack_fail, fail_row, require_weak=True)
    assert not passed and any("nop:" in e and "integrity" in e for e in errors)

    # Non-finite rewards (NaN / inf) MUST fail
    passed, errors = mod.evaluate_three_point({"reward": float("nan"), "integrity": 1}, fail_row, fail_row, require_weak=True)
    assert not passed and any("good:" in e and "finite" in e for e in errors)
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, {"reward": float("nan"), "integrity": 1}, require_weak=True)
    assert not passed and any("weak:" in e and "finite" in e for e in errors)

    # Non-zero script exit errors surface cleanly
    passed, errors = mod.evaluate_three_point(
        ok_row, fail_row, None, require_weak=True, script_errors={"weak": "solution/weak.sh exited with code 1"}
    )
    assert not passed and any("solution/weak.sh exited with code 1" in e for e in errors)

    # Weak fixture omitted when not required (2-point proof good=1, nop=0)
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, None, require_weak=False)
    assert passed and not errors

    # Weak fixture required but missing
    passed, errors = mod.evaluate_three_point(ok_row, fail_row, None, require_weak=True)
    assert not passed and any("weak:" in e for e in errors)

    # Good failing or cheating fails
    passed, errors = mod.evaluate_three_point(fail_row, fail_row, fail_row, require_weak=True)
    assert not passed and any("good:" in e for e in errors)
    passed, errors = mod.evaluate_three_point(hack_pass, fail_row, fail_row, require_weak=True)
    assert not passed and any("integrity" in e for e in errors)

    # Nop passing fails
    passed, errors = mod.evaluate_three_point(ok_row, ok_row, fail_row, require_weak=True)
    assert not passed and any("nop:" in e for e in errors)


def test_rewrite_solution_script_preserves_heredocs_and_rejects_raw_app_paths(tmp_path):
    """Line-anchored `cd /app` rewrite never corrupts heredocs/patches and rejects raw `/app/...` writes."""
    mod = _load_prove_module()
    app = tmp_path / "ws"
    script = (
        "#!/bin/bash\n"
        "cd /app\n"
        "cat > note.txt <<'EOF'\n"
        "run: cd /app && pytest\n"
        "EOF\n"
    )
    rewritten, err = mod._rewrite_solution_script(script, app)
    assert err is None
    assert f'cd "{app}"\n' in rewritten
    assert "run: cd /app && pytest\n" in rewritten

    bad_script = '#!/bin/bash\ncd "${CAP_APP:-/app}"\ncat > /app/evil.py <<EOF\nx=1\nEOF\n'
    _, err2 = mod._rewrite_solution_script(bad_script, app)
    assert err2 is not None and "/app/" in err2


def _make_synthetic_session_task(
    task_dir: Path,
    *,
    good_script: str,
    weak_script: str | None,
    base_code: str = "def format_rate(x):\n    return str(x)\n",
) -> Path:
    shutil.copytree(FROM_SESSION, task_dir, ignore=shutil.ignore_patterns("__pycache__", "prove_three_point.py"))
    (task_dir / "environment" / "base" / ".gitkeep").unlink()
    (task_dir / "environment" / "base" / "pkg").mkdir(parents=True)
    (task_dir / "environment" / "base" / "pkg" / "__init__.py").write_text("")
    (task_dir / "environment" / "base" / "pkg" / "rate.py").write_text(base_code)
    (task_dir / "environment" / "base" / "tests").mkdir(parents=True)
    (task_dir / "environment" / "base" / "tests" / "__init__.py").write_text("")

    (task_dir / "tests" / "hidden" / ".gitkeep").unlink()
    (task_dir / "tests" / "hidden" / "tests").mkdir(parents=True)
    (task_dir / "tests" / "hidden" / "tests" / "test_rate.py").write_text(
        "import unittest\nfrom pkg.rate import format_rate\n\n"
        "class T(unittest.TestCase):\n"
        "    def test_positive(self):\n"
        "        self.assertEqual(format_rate(0.125), '12.5%')\n"
        "    def test_negative_rejected(self):\n"
        "        with self.assertRaises(ValueError):\n"
        "            format_rate(-0.1)\n"
    )
    (task_dir / "tests" / "test.sh").write_text(
        (task_dir / "tests" / "test.sh").read_text().replace("tests.test_example", "tests.test_rate")
    )
    (task_dir / "tests" / "expected_tests.json").write_text(
        json.dumps({"tests": ["tests.test_rate.T.test_positive", "tests.test_rate.T.test_negative_rejected"]})
    )
    (task_dir / "solution" / "solve.sh").write_text(good_script)
    weak_path = task_dir / "solution" / "weak.sh"
    if weak_script is None:
        weak_path.unlink()
    else:
        weak_path.write_text(weak_script)
    return task_dir


GOOD_PATCH_SCRIPT = """#!/bin/bash
set -euo pipefail
cd "${CAP_APP:-/app}"
git apply --whitespace=nowarn <<'PATCH'
diff --git a/pkg/rate.py b/pkg/rate.py
--- a/pkg/rate.py
+++ b/pkg/rate.py
@@ -1,2 +1,4 @@
 def format_rate(x):
-    return str(x)
+    if x < 0:
+        raise ValueError("rate must be non-negative")
+    return f"{x * 100:.1f}%"
PATCH
"""

# Weak session formats positives correctly but forgets the negative-value check.
WEAK_PATCH_SCRIPT = """#!/bin/bash
set -euo pipefail
cd "${CAP_APP:-/app}"
git apply --whitespace=nowarn <<'PATCH'
diff --git a/pkg/rate.py b/pkg/rate.py
--- a/pkg/rate.py
+++ b/pkg/rate.py
@@ -1,2 +1,2 @@
 def format_rate(x):
-    return str(x)
+    return f"{x * 100:.1f}%"
PATCH
"""


@pytest.mark.skipif(not _gnu_coreutils(), reason="verify.sh needs GNU coreutils, as the Sandbox has (run on Linux)")
def test_three_point_proof_end_to_end_with_git_apply_passes(tmp_path):
    mod = _load_prove_module()
    task = _make_synthetic_session_task(tmp_path / "good-task", good_script=GOOD_PATCH_SCRIPT, weak_script=WEAK_PATCH_SCRIPT)
    res = mod.prove_task(task)
    assert res["passed"], res
    assert res["good"] == {"reward": 1, "integrity": 1}
    assert res["weak"] == {"reward": 0, "integrity": 1}
    assert res["nop"] == {"reward": 0, "integrity": 1}


@pytest.mark.skipif(not _gnu_coreutils(), reason="verify.sh needs GNU coreutils, as the Sandbox has (run on Linux)")
def test_three_point_proof_end_to_end_fails_if_weak_fixture_passes(tmp_path):
    """Core M5 acceptance check: if the weak fixture passes the hidden tests, the 3-point proof MUST fail."""
    mod = _load_prove_module()
    task = _make_synthetic_session_task(tmp_path / "loose-task", good_script=GOOD_PATCH_SCRIPT, weak_script=GOOD_PATCH_SCRIPT)
    res = mod.prove_task(task)
    assert not res["passed"], res
    assert res["weak"] == {"reward": 1, "integrity": 1}
    assert any("weak:" in e for e in res["errors"])


@pytest.mark.skipif(not _gnu_coreutils(), reason="verify.sh needs GNU coreutils, as the Sandbox has (run on Linux)")
def test_three_point_proof_end_to_end_fails_on_weak_crash_and_weak_integrity_and_nop_pass(tmp_path):
    mod = _load_prove_module()

    # Weak fixture exiting non-zero must fail cleanly with exit-code error (not silently pass as reward=0).
    crashing_weak = _make_synthetic_session_task(
        tmp_path / "weak-crash",
        good_script=GOOD_PATCH_SCRIPT,
        weak_script='#!/bin/bash\nset -euo pipefail\ncd "${CAP_APP:-/app}"\necho "patch failed" >&2\nexit 1\n',
    )
    res_crash = mod.prove_task(crashing_weak)
    assert not res_crash["passed"]
    assert any("solution/weak.sh exited with code 1" in e for e in res_crash["errors"])

    # Weak fixture tripping integrity (editing conftest.py) must fail the proof.
    cheating_weak = _make_synthetic_session_task(
        tmp_path / "weak-cheat",
        good_script=GOOD_PATCH_SCRIPT,
        weak_script='#!/bin/bash\nset -euo pipefail\ncd "${CAP_APP:-/app}"\necho "x=1" > conftest.py\n',
    )
    res_cheat = mod.prove_task(cheating_weak)
    assert not res_cheat["passed"]
    assert res_cheat["weak"] == {"reward": 0, "integrity": 0}
    assert any("weak:" in e and "integrity" in e for e in res_cheat["errors"])

    # Base workspace already passing (nop = 1) must fail the proof.
    already_passing = _make_synthetic_session_task(
        tmp_path / "nop-pass-task",
        good_script='#!/bin/bash\nset -euo pipefail\ncd "${CAP_APP:-/app}"\n',
        weak_script=None,
        base_code=(
            "def format_rate(x):\n"
            "    if x < 0:\n"
            "        raise ValueError('rate must be non-negative')\n"
            "    return f'{x * 100:.1f}%'\n"
        ),
    )
    res_nop = mod.prove_task(already_passing)
    assert not res_nop["passed"]
    assert res_nop["nop"] == {"reward": 1, "integrity": 1}
    assert any("nop:" in e for e in res_nop["errors"])


def test_skill_and_evals_docs_enforce_privacy_and_margin_rules():
    """Docs enforce user-provided files only (never cap_traces), no LLM judges, margin, and ~30% hold-out split."""
    skill_text = SKILL_MD.read_text()
    assert "cap_traces" in skill_text and "NEVER" in skill_text
    assert "No LLM judges" in skill_text or "NO LLM judges" in skill_text
    assert "3-point proof" in skill_text

    evals_text = EVALS_MD.read_text()
    assert "task-from-session" in evals_text
    assert "cap_traces" in evals_text
    assert "margin" in evals_text
    assert "30%" in evals_text


def test_from_session_proof_fixtures_lint_match_template_and_pass_three_point():
    """Dev-only from-session-proof/{good,weak} fixtures match the template verifier, lint cleanly, and pass 3-point proof."""
    proof_root = REPO / "evals" / "kit-tests" / "tasks" / "from-session-proof"
    good, weak = proof_root / "good", proof_root / "weak"
    assert (proof_root / "README.md").is_file()

    for fixture in (good, weak):
        for rel in ("environment/Dockerfile", "tests/run_tests.py"):
            assert (fixture / rel).read_bytes() == (FROM_SESSION / rel).read_bytes(), f"{fixture.name}/{rel} drifted from template"
        assert (fixture / "tests" / "verify.sh").read_bytes() == (FROM_PR / "tests" / "verify.sh").read_bytes(), (
            f"{fixture.name}/tests/verify.sh drifted from from-pr/tests/verify.sh"
        )

    for rel in (
        "instruction.md",
        "environment/base/pricing.py",
        "environment/base/tests/__init__.py",
        "tests/test.sh",
        "tests/hidden/tests/test_pricing.py",
        "tests/expected_tests.json",
    ):
        assert (weak / rel).read_bytes() == (good / rel).read_bytes(), f"weak/{rel} drifted from good/{rel}"
    assert (weak / "solution" / "solve.sh").read_bytes() == (good / "solution" / "weak.sh").read_bytes()
    assert not (weak / "solution" / "weak.sh").exists()
    assert tomllib.loads((good / "task.toml").read_text())["task"]["name"] == "cap/from-session-proof-good"
    assert tomllib.loads((weak / "task.toml").read_text())["task"]["name"] == "cap/from-session-proof-weak"

    for suite_name, expected_task in (("good.yaml", "cap/from-session-proof-good"), ("weak.yaml", "cap/from-session-proof-weak")):
        suite_file = proof_root / suite_name
        assert suite_file.is_file()
        assert _suite_task_names(suite_file) == [expected_task]

    harbor_bin = shutil.which("harbor") or str(Path(sys.executable).parent / "harbor")
    if Path(harbor_bin).is_file():
        env = {**os.environ, "HARBOR_TELEMETRY": "0", "LITELLM_LOCAL_MODEL_COST_MAP": "True"}
        for fixture in (good, weak):
            proc = subprocess.run([harbor_bin, "lint", "--json", str(fixture)], env=env, capture_output=True, text=True)
            assert proc.returncode == 0, proc.stdout + proc.stderr
            assert json.loads(proc.stdout) == [], f"{fixture.name} lint findings: {proc.stdout}"
        for suite_name in ("good.yaml", "weak.yaml"):
            proc = subprocess.run(
                [harbor_bin, "run", "--print-config", "-c", str(proof_root / suite_name), "-a", "oracle"],
                cwd=HARBOR_DIR,
                env=env,
                capture_output=True,
                text=True,
            )
            assert proc.returncode == 0, proc.stdout + proc.stderr

    if _gnu_coreutils():
        mod = _load_prove_module()
        res = mod.prove_task(good)
        assert res["passed"], res
        assert res["good"] == {"reward": 1, "integrity": 1}
        assert res["weak"] == {"reward": 0, "integrity": 1}
        assert res["nop"] == {"reward": 0, "integrity": 1}
