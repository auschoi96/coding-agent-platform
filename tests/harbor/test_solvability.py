"""S3a: AST public-symbol advisory check (cap_harbor/solvability.py) and from-session / evals.md contract tests."""

import importlib.util
import shutil
import tarfile
import tempfile
import tomllib
from pathlib import Path

import pytest

from cap_harbor import solvability as solv
from conftest import HARBOR_DIR

REPO_ROOT = HARBOR_DIR.parents[1]


def _make_task(tmp_path: Path, *, base_files: dict[str, str], hidden_files: dict[str, str], instruction: str, import_roots: str = "") -> Path:
    task_dir = tmp_path / "task"
    for rel, body in base_files.items():
        p = task_dir / "environment" / "base" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body, encoding="utf-8")
    for rel, body in hidden_files.items():
        p = task_dir / "tests" / "hidden" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body, encoding="utf-8")
    (task_dir / "instruction.md").write_text(instruction, encoding="utf-8")
    if import_roots:
        test_sh = task_dir / "tests" / "test.sh"
        test_sh.parent.mkdir(parents=True, exist_ok=True)
        test_sh.write_text(f'#!/bin/bash\nexport CAP_IMPORT_ROOTS="{import_roots}"\n', encoding="utf-8")
    return task_dir


def test_warns_on_unmentioned_new_public_symbols_via_import_from_alias_and_chained_import(tmp_path):
    task = _make_task(
        tmp_path,
        base_files={
            "pkg/__init__.py": "",
            "pkg/math_ops.py": (
                "import time\n"
                "Z_95, Z_80 = 1.96, 0.84\n"
                "class ExistingClass:\n    @staticmethod\n    def method():\n        return 1\n"
                "def existing_fn(x):\n    return x\n"
                "DEFAULT_SCALE: int = 1\n"
            ),
        },
        hidden_files={
            "tests/test_ops.py": (
                "import os\n"
                "import pkg.math_ops\n"
                "import pkg.math_ops as ops\n"
                "from pkg.math_ops import existing_fn, compute_weighted_median, _private_helper, DEFAULT_SCALE, Z_95\n"
                "def test_all():\n"
                "    assert pkg.math_ops.chained_fn()\n"
                "    assert pkg.math_ops.ExistingClass.method() == 1\n"
                "    assert ops.time.monotonic() >= 0\n"
                "    assert ops.NormalizeMode.STRICT\n"
                "    assert ops._internal_flag\n"
                "    assert os.path.join('a', 'b')\n"
            ),
        },
        instruction="Extend `pkg/math_ops.py` with weighted median support. Do not break `existing_fn`.",
        import_roots=".",
    )
    warnings = solv.check_task(task)
    assert len(warnings) == 3
    assert any("pkg.math_ops.compute_weighted_median" in w for w in warnings)
    assert any("pkg.math_ops.NormalizeMode" in w for w in warnings)
    assert any("pkg.math_ops.chained_fn" in w for w in warnings)
    joined = "\n".join(warnings)
    for ok in ("existing_fn", "DEFAULT_SCALE", "Z_95", "time", "ExistingClass", "method", "_private_helper", "_internal_flag", "os."):
        assert ok not in joined


def test_word_boundary_namespace_packages_and_hidden_helpers(tmp_path):
    # Partial substring ("compute_weighted_median_v2") must NOT silence "compute_weighted_median".
    # Namespace packages and hidden-test helpers under tests/ produce zero false positives.
    task = _make_task(
        tmp_path,
        base_files={
            "pkg/__init__.py": "",
            "pkg/impl.py": "def existing_fn():\n    return 1\n",
            "ns/sub/leaf.py": "def leaf_fn():\n    return 2\n",
            "tests/__init__.py": "",
        },
        hidden_files={
            "tests/helpers.py": "def make_row():\n    return {}\n",
            "tests/test_all.py": (
                "from pkg.impl import existing_fn, compute_weighted_median\n"
                "from ns import sub\n"
                "from tests.helpers import make_row\n"
                "def test_x():\n"
                "    assert existing_fn() and sub.leaf.leaf_fn() and make_row() == {}\n"
            ),
        },
        instruction="Implement `compute_weighted_median_v2` in `pkg/impl.py`.",
    )
    warnings = solv.check_task(task)
    assert len(warnings) == 1 and "pkg.impl.compute_weighted_median" in warnings[0]

    (task / "instruction.md").write_text("Implement `compute_weighted_median` in `pkg/impl.py`.", encoding="utf-8")
    assert solv.check_task(task) == []


def test_src_layout_cap_import_roots_module_roots_and_corrupt_files(tmp_path):
    # src/ layout with CAP_IMPORT_ROOTS="src": indexes pkg.sub (not src.pkg.sub).
    task = _make_task(
        tmp_path,
        base_files={"src/pkg/__init__.py": "", "src/pkg/sub.py": "def old_fn():\n    return 1\n"},
        hidden_files={
            "test_src.py": "from pkg.sub import old_fn, new_fn\n",
            "test_broken.py": "def broken(:\n",
        },
        instruction="Update `pkg.sub`.",
        import_roots="src",
    )
    warnings = solv.check_task(task)
    assert any("pkg.sub.new_fn" in w for w in warnings)
    assert not any("old_fn" in w for w in warnings)
    assert any("could not parse test_broken.py" in w for w in warnings)

    # Non-UTF-8 instruction.md does not crash check_task().
    (task / "instruction.md").write_bytes(b"\xff\xfe\x00bad")
    assert any("pkg.sub.new_fn" in w for w in solv.check_task(task))

    # Separate module_roots checks a brand-new top-level module absent from base/.
    brand_new = _make_task(
        tmp_path / "new",
        base_files={"README.md": "empty\n"},
        hidden_files={"test_new.py": "from pii_scanner import scan_records\n"},
        instruction="Create a PII scanner.",
    )
    assert any(
        "pii_scanner.scan_records" in w
        for w in solv.check_symbols(brand_new / "environment" / "base", brand_new / "tests" / "hidden", "Create a PII scanner.", module_roots=["pii_scanner"])
    )

    with pytest.raises(SystemExit) as exc:
        solv.main([])
    assert exc.value.code == 2


def test_cli_exits_zero_and_prints_advisory_warnings(tmp_path, capsys):
    task = _make_task(
        tmp_path,
        base_files={"mod.py": "VALUE: int = 1\n"},
        hidden_files={"test_mod.py": "from mod import VALUE, new_symbol\n"},
        instruction="Update `mod.py`.",
    )
    solv.main([str(task)])
    out = capsys.readouterr().out
    assert "mod.new_symbol" in out and "VALUE" not in out


def test_prove_three_point_surfaces_solvability_and_handles_shallow_path(tmp_path):
    src_script = HARBOR_DIR / "task-template" / "from-session" / "tests" / "prove_three_point.py"
    spec = importlib.util.spec_from_file_location("prove_three_point_s3a", src_script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    task = _make_task(
        tmp_path,
        base_files={"rate.py": "def format_rate(x):\n    return str(x)\n"},
        hidden_files={"test_rate.py": "from rate import parse_rate\n"},
        instruction="Update rate handling in `rate.py`.",
    )
    warnings = mod._template_warnings(task)
    assert any("rate.parse_rate" in w for w in warnings)

    standalone = tmp_path / "prove_three_point.py"
    shutil.copy2(src_script, standalone)
    spec2 = importlib.util.spec_from_file_location("prove_three_point_standalone", standalone)
    mod2 = importlib.util.module_from_spec(spec2)
    spec2.loader.exec_module(mod2)
    assert isinstance(mod2._template_warnings(task), list)


def test_zero_false_warnings_across_all_repo_tasks():
    """Owner 21:38Z bar: zero false warnings across existing repo tasks (including unpacked repo.tar.gz tasks)."""
    task_dirs = sorted(p.parent for p in (REPO_ROOT / "evals").rglob("task.toml"))
    assert len(task_dirs) >= 59
    findings: dict[str, list[str]] = {}
    for d in task_dirs:
        rel = d.relative_to(REPO_ROOT).as_posix()
        w = solv.check_task(d)
        if not w and (d / "environment" / "repo.tar.gz").is_file() and (d / "tests" / "hidden").is_dir():
            inst = (d / "instruction.md").read_text(encoding="utf-8", errors="replace") if (d / "instruction.md").is_file() else ""
            with tempfile.TemporaryDirectory(prefix="solv-repo-") as td:
                with tarfile.open(d / "environment" / "repo.tar.gz", "r:gz") as tf:
                    tf.extractall(td, filter="data")
                w = solv.check_symbols(Path(td), d / "tests" / "hidden", inst, import_roots=solv._import_roots_from_test_sh(d))
        if w:
            findings[rel] = w
    # pr-208's hidden test genuinely asserts two unmentioned constants (CRED_DATABRICKS, CRED_EXTRA);
    # zero false warnings across every task in the repository.
    pr208 = findings.pop("evals/kit-tests/tasks/cap-kit/pr-208", [])
    assert len(pr208) == 2
    assert any("cap_harbor.integrity.CRED_DATABRICKS" in w for w in pr208)
    assert any("cap_harbor.integrity.CRED_EXTRA" in w for w in pr208)
    assert findings == {}


def test_s3a_template_skill_and_evals_md_contracts():
    from_pr = HARBOR_DIR / "task-template" / "from-pr" / "tests"
    from_sess = HARBOR_DIR / "task-template" / "from-session" / "tests"
    assert (from_sess / "run_tests.py").read_bytes() == (from_pr / "run_tests.py").read_bytes()
    runner_marker = 'python3 -I "$here/run_tests.py" "${CAP_TEST_RUNNER:-}" "$app" "$results" "${targets[@]}"\n'
    pr_text = (from_pr / "verify.sh").read_text(encoding="utf-8")
    sess_text = (from_sess / "verify.sh").read_text(encoding="utf-8")
    assert runner_marker in pr_text and runner_marker in sess_text
    assert 'rm -f "$results" "$logs/metric-values.json" "$logs/metric-provenance.json"\n' in sess_text
    assert (
        sess_text.split(runner_marker, 1)[0] + runner_marker
    ).replace(" metrics=${CAP_METRICS:-$here/metrics.json}\n", "\n", 1).replace(
        'rm -f "$results" "$logs/metric-values.json" "$logs/metric-provenance.json"\n',
        'rm -f "$results"\n',
        1,
    ) == pr_text.split(runner_marker, 1)[0] + runner_marker

    toml_text = (HARBOR_DIR / "task-template" / "from-session" / "task.toml").read_text(encoding="utf-8")
    parsed = tomllib.loads(toml_text)
    assert parsed["metadata"]["session_label"] == "good"
    for key in ("expected_tools", "expected_mcp_servers", "token_budget_p90"):
        assert key in toml_text

    evals_text = (REPO_ROOT / ".agents" / "skills" / "kit-admin" / "evals.md").read_text(encoding="utf-8")
    assert "What do you want your agents to mostly do, and what are you looking to monitor and improve?" in evals_text
    assert "would you block it?" not in evals_text
    assert "pass rate only" in evals_text
    assert "card.costs_more" in evals_text and "card.tokens" not in evals_text and "not shown on the card" in evals_text
    assert "Goal → how it's measured" in evals_text
    assert "report only" in evals_text
    assert "cost_preview.py" in evals_text and '"Cost preview"' in evals_text
    assert "the cost from `evals-reference.md`" not in evals_text
    assert "$0.43" not in evals_text and "$4.30" not in evals_text

    ref_text = (REPO_ROOT / ".agents" / "skills" / "kit-admin" / "evals-reference.md").read_text(encoding="utf-8")
    assert "**Cost preview**" in ref_text
    assert "cap_evals.harbor_trial_usage" in ref_text and "--from-json" in ref_text
    assert 'envs/$KIT_ENV/prices.yaml' in ref_text
    assert "$0.43" not in ref_text and "$4.30" not in ref_text

    skill_text = (HARBOR_DIR / "skills" / "task-from-session" / "SKILL.md").read_text(encoding="utf-8")
    assert "cap_harbor.solvability" in skill_text
    assert "session_label" in skill_text and "never gated" in skill_text
