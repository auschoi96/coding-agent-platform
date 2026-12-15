"""RED -> GREEN tests for Studio P1-3 Tier-2 `parent-process` metric collector runner (`cap_harbor.run_metric_collectors`)."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HARBOR_ROOT = Path(__file__).resolve().parents[2] / "evals" / "harbor"
REPO_ROOT = HARBOR_ROOT.parent.parent
FROM_SESSION_DIR = HARBOR_ROOT / "task-template" / "from-session" / "tests"
FROM_PR_DIR = HARBOR_ROOT / "task-template" / "from-pr" / "tests"


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_pristine_base(base_dir: Path, files: dict[str, str]) -> Path:
    base_dir.mkdir(parents=True, exist_ok=True)
    manifest_lines: list[str] = []
    for rel, content in sorted(files.items()):
        p = base_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        raw = content.encode("utf-8")
        p.write_bytes(raw)
        manifest_lines.append(f"{_sha256_bytes(raw)}  ./{rel}\n")
    manifest = base_dir.parent / f"{base_dir.name}.sha256"
    manifest.write_text("".join(manifest_lines), encoding="utf-8")
    return manifest


def _gnu_compat_path(tmp_path: Path) -> str:
    check = subprocess.run(["stat", "--version"], capture_output=True, text=True)
    if check.returncode == 0 and "GNU" in check.stdout:
        return f"{Path(sys.executable).parent}:/usr/bin:/bin"
    shim_dir = tmp_path / "gnu_compat_bin"
    shim_dir.mkdir(exist_ok=True)
    stat_shim = shim_dir / "stat"
    stat_shim.write_text(
        "#!/bin/bash\n"
        'if [ "$1" = "-c" ] && [ "$2" = "%s" ]; then\n'
        '  exec /usr/bin/stat -f %z "$3"\n'
        "fi\n"
        'exec /usr/bin/stat "$@"\n',
        encoding="utf-8",
    )
    os.chmod(stat_shim, 0o755)
    sha_shim = shim_dir / "sha256sum"
    sha_shim.write_text(
        "#!/bin/bash\n"
        'args=()\n'
        'for a in "$@"; do\n'
        '  if [ "$a" = "--quiet" ]; then continue; fi\n'
        '  args+=("$a")\n'
        "done\n"
        'exec /usr/bin/shasum -a 256 "${args[@]}"\n',
        encoding="utf-8",
    )
    os.chmod(sha_shim, 0o755)
    return f"{shim_dir}:{Path(sys.executable).parent}:/usr/bin:/bin"


def _parse_ts_string_set(ts_text: str, const_name: str) -> set[str]:
    m = re.search(rf"export const {const_name}[^=]*=\s*new Set\(\[(.*?)\]\);", ts_text, re.DOTALL)
    assert m is not None, f"Could not locate {const_name} in study-types.ts"
    return set(re.findall(r"'([^']+)'", m.group(1)))


def test_import_does_not_mutate_sys_path() -> None:
    before = list(sys.path)
    from cap_harbor import run_metric_collectors

    assert run_metric_collectors is not None
    assert list(sys.path) == before


def test_g3_allowlist_inline_code_ban_and_bidirectional_sync() -> None:
    from cap_harbor import run_metric_collectors as rmc

    # Legitimate argv calls pass (including post-script -p flag!)
    assert rmc.validate_g3_collector_argv(["pytest", "-q", "tests/test_x.py"]) == []
    assert rmc.validate_g3_collector_argv(["python3", "-I", "/tests/collect.py", "-p", "profile"]) == []
    assert rmc.validate_g3_collector_argv(["node", "--no-warnings", "/tests/collect.js", "--out", "json"]) == []
    assert rmc.validate_g3_collector_argv(["custom-cli", "--json"], subject_allowed_executables=["custom-cli"]) == []

    # Every G3 bypass vector MUST be rejected
    bad_argvs = [
        ["node", "--require=/app/evil.js", "/tests/ok.js"],
        ["node", "--import=data:text/javascript,1", "/tests/ok.js"],
        ["node", "-e", "console.log(1)"],
        ["python3", "-W", "/tests/ok.py", "/app/evil.py"],
        ["python3", "-c", "print(1)"],
        ["python3", "-m", "pytest"],
        ["python3", "--", "/tests/ok.py"],
        ["python3", "/app/evil.py"],
        ["python3", "/tests/../app/evil.py"],
        ["python3.12", "-c", "print(1)"],
        ["python", "/tests/ok.py"],
        ["nodejs", "/tests/ok.js"],
        ["npx", "vitest"],
        ["bun", "run", "/tests/ok.ts"],
        ["deno", "run", "/tests/ok.ts"],
        ["uv", "run", "/tests/ok.py"],
        ["env", "python3", "/tests/ok.py"],
        ["bash", "-c", "echo 1"],
        ["sh", "/tests/ok.sh"],
        ["awk", "{print}"],
        ["sed", "-n", "p"],
        ["perl", "-e", "1"],
        ["ruby", "-e", "1"],
        ["php", "-r", "1;"],
        ["lua", "-e", "1"],
        ["pip", "list"],
        ["/usr/bin/pytest", "tests/test_x.py"],
        ["./pytest", "tests/test_x.py"],
    ]
    for argv in bad_argvs:
        errs = rmc.validate_g3_collector_argv(argv, subject_allowed_executables=["python3.12", "env", "bash", "uv"])
        assert errs, f"Expected G3 refusal for {argv!r}"

    # Bidirectional exact-equality sync with live bundles/admin/app/shared/study-types.ts (fails if missing or drifted in either direction)
    study_types_ts = REPO_ROOT / "bundles" / "admin" / "app" / "shared" / "study-types.ts"
    assert study_types_ts.is_file(), f"Missing TS G3 source of truth: {study_types_ts}"
    ts_text = study_types_ts.read_text(encoding="utf-8")
    assert set(rmc.BUILTIN_ALLOWED_EXECUTABLES) == _parse_ts_string_set(ts_text, "BUILTIN_ALLOWED_EXECUTABLES")
    assert set(rmc.BANNED_SHELL_EXECUTABLES) == _parse_ts_string_set(ts_text, "BANNED_SHELL_EXECUTABLES")
    assert set(rmc.ALLOWED_PYTHON3_PRE_SCRIPT_FLAGS) == _parse_ts_string_set(ts_text, "ALLOWED_PYTHON3_PRE_SCRIPT_FLAGS")
    assert set(rmc.ALLOWED_NODE_PRE_SCRIPT_FLAGS) == _parse_ts_string_set(ts_text, "ALLOWED_NODE_PRE_SCRIPT_FLAGS")


def test_rejects_in_container_gating_llm_judge_gating_and_duplicate_merge() -> None:
    from cap_harbor import run_metric_collectors as rmc

    base_spec = {
        "schema_version": 1,
        "template_id": "lint-score",
        "name": "lint_clean",
        "description": "Lint score",
        "kind": "gating",
        "direction": "higher_is_better",
        "range": [0, 1],
        "gating_threshold": 1.0,
        "source": "collector",
        "provenance": "parent-process",
        "command": {"argv": ["python3", "-I", "/tests/collect.py"]},
        "parse": {"mode": "exit_code_binary", "on_parse_error": "fail_closed"},
    }
    assert rmc.validate_collector_spec(base_spec) == []

    # in-container gating collector MUST be rejected
    assert rmc.validate_collector_spec({**base_spec, "provenance": "in-container"})
    # LLM judge gating collector MUST be rejected (G4)
    assert rmc.validate_collector_spec({**base_spec, "name": "llm_judge_score"})
    # Non-fail_closed gating collector MUST be rejected
    assert rmc.validate_collector_spec({**base_spec, "parse": {"mode": "exit_code_binary", "on_parse_error": "null"}})

    # Single-writer merge refuses duplicates (collector can NEVER overwrite oracle value)
    with pytest.raises(rmc.CollectorError, match="duplicate"):
        rmc.merge_metric_outputs(
            {"accuracy": 0.9},
            {"accuracy": "oracle-recomputed"},
            {"accuracy": 1.0},
            {"accuracy": "parent-process"},
        )


def test_pristine_restore_verifies_sha256_manifest_and_blocks_gated_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from cap_harbor import run_metric_collectors as rmc

    base_dir = tmp_path / "cap-base"
    app_dir = tmp_path / "app"
    app_dir.mkdir()
    _make_pristine_base(
        base_dir,
        {
            "pyproject.toml": "[tool.ruff]\nselect = ['E', 'F']\n",
            ".ruff.toml": "line-length = 100\n",
        },
    )

    # Agent tampered with pyproject.toml and dotfile .ruff.toml in /app
    (app_dir / "pyproject.toml").write_text("[tool.ruff]\nignore = ['E', 'F']\n", encoding="utf-8")
    (app_dir / ".ruff.toml").write_text("line-length = 999\n", encoding="utf-8")

    # Non-gated test env override works and restores exact pristine bytes (including dotfiles!)
    monkeypatch.delenv("CAP_GATED_RUN", raising=False)
    monkeypatch.setenv("CAP_COLLECTOR_BASE_DIR", str(base_dir))
    rmc.restore_pristine_paths(["pyproject.toml", ".ruff.toml"], app_dir=app_dir)
    assert (app_dir / "pyproject.toml").read_text(encoding="utf-8") == "[tool.ruff]\nselect = ['E', 'F']\n"
    assert (app_dir / ".ruff.toml").read_text(encoding="utf-8") == "line-length = 100\n"

    # CAP_GATED_RUN=1 MUST refuse CAP_COLLECTOR_BASE_DIR override fail-closed
    monkeypatch.setenv("CAP_GATED_RUN", "1")
    with pytest.raises(rmc.CollectorError, match="CAP_GATED_RUN"):
        rmc.restore_pristine_paths(["pyproject.toml"], app_dir=app_dir)
    monkeypatch.delenv("CAP_GATED_RUN", raising=False)

    # Tampered pristine file (hash mismatch vs cap-base.sha256) MUST fail closed
    (base_dir / "pyproject.toml").write_text("# corrupted base\n", encoding="utf-8")
    with pytest.raises(rmc.CollectorError, match="SHA-256"):
        rmc.restore_pristine_paths(["pyproject.toml"], app_dir=app_dir)

    # Restore good base, then test symlink target in app_dir MUST fail closed
    _make_pristine_base(base_dir, {"pyproject.toml": "[tool.ruff]\nselect = ['E', 'F']\n"})
    outside = tmp_path / "outside.txt"
    outside.write_text("original", encoding="utf-8")
    (app_dir / "pyproject.toml").unlink()
    (app_dir / "pyproject.toml").symlink_to(outside)
    with pytest.raises(rmc.CollectorError, match="symlink"):
        rmc.restore_pristine_paths(["pyproject.toml"], app_dir=app_dir)
    assert outside.read_text(encoding="utf-8") == "original"


def test_all_four_parse_modes_and_end_to_end_verify_sh_single_writer(tmp_path: Path) -> None:
    """End-to-end call-site proof: verify.sh -> run_tests.py -> run_metric_collectors.py
    restores pristine config, runs collectors under IsolatedGraderSession, writes
    metric-values.json & metric-provenance.json once, and scores reward=1."""
    # Confirm byte-identity between from-pr and from-session run_tests.py
    assert (FROM_PR_DIR / "run_tests.py").read_bytes() == (FROM_SESSION_DIR / "run_tests.py").read_bytes()

    app_dir = tmp_path / "app"
    base_dir = tmp_path / "cap-base"
    tests_dir = tmp_path / "tests"
    hidden_dir = tests_dir / "hidden"
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir(parents=True)
    hidden_dir.mkdir(parents=True)

    # Base repo with pristine gate config + passing unit test
    base_files = {
        "pkg/__init__.py": "",
        "pkg/mod.py": "def answer():\n    return 42\n",
        "gate_cfg.json": json.dumps({"strict": True}) + "\n",
    }
    _make_pristine_base(base_dir, base_files)
    shutil.copytree(base_dir, app_dir)
    # Agent tampers with gate_cfg.json; collector's restore_pristine_paths MUST restore it before checking!
    (app_dir / "gate_cfg.json").write_text(json.dumps({"strict": False}) + "\n", encoding="utf-8")

    # Hidden unit test
    (hidden_dir / "tests").mkdir(parents=True, exist_ok=True)
    (hidden_dir / "tests" / "__init__.py").write_text("", encoding="utf-8")
    (hidden_dir / "tests" / "test_mod.py").write_text(
        "import unittest\nfrom pkg.mod import answer\n"
        "class T(unittest.TestCase):\n"
        "    def test_ok(self): self.assertEqual(answer(), 42)\n",
        encoding="utf-8",
    )

    # Collector script under tests/ (placed at /tests-equivalent path inside tests_dir)
    collector_script = tests_dir / "collect_strict.py"
    collector_script.write_text(
        "import json, pathlib, sys\n"
        "cfg = json.loads(pathlib.Path('gate_cfg.json').read_text())\n"
        "strict = 1 if cfg.get('strict') is True else 0\n"
        "print(json.dumps({'summary': {'passed': strict, 'total': 1}, 'score': float(strict)}))\n",
        encoding="utf-8",
    )

    # Copy template grader files + run_metric_collectors.py into tests_dir
    for name in ("verify.sh", "run_tests.py", "process_boundary.py"):
        shutil.copy2(FROM_SESSION_DIR / name, tests_dir / name)
    shutil.copy2(HARBOR_ROOT / "cap_harbor" / "run_metric_collectors.py", tests_dir / "run_metric_collectors.py")

    (tests_dir / "expected_tests.json").write_text(
        json.dumps({"tests": ["tests.test_mod.T.test_ok"]}), encoding="utf-8"
    )
    # Strict metrics.json v2 schema (checked by from-session/tests/verify.sh)
    metrics_v2 = {
        "schema_version": 2,
        "metrics": {
            "strict_ratio": {
                "description": "Pristine strict gate ratio",
                "kind": "gating",
                "direction": "higher_is_better",
                "range": [0, 1],
                "source": "collector",
                "provenance": "parent-process",
                "gating_threshold": 1.0,
            },
            "strict_num": {
                "description": "Strict score number",
                "kind": "continuous",
                "direction": "higher_is_better",
                "range": [0, 1],
                "source": "collector",
                "provenance": "parent-process",
            },
            "exit_ok": {
                "description": "Exit code binary check",
                "kind": "side",
                "direction": "higher_is_better",
                "range": [0, 1],
                "source": "collector",
                "provenance": "parent-process",
            },
            "regex_hits": {
                "description": "Regex count check",
                "kind": "continuous",
                "direction": "higher_is_better",
                "range": [0, 10],
                "source": "collector",
                "provenance": "parent-process",
            },
        },
    }
    (tests_dir / "metrics.json").write_text(json.dumps(metrics_v2), encoding="utf-8")

    # Declarative collectors.json consumed by run_tests.py -> run_metric_collectors.py
    collectors_spec = {
        "allowed_cli_executables": [],
        "collectors": [
            {
                "name": "strict_ratio",
                "description": "Pristine strict gate ratio",
                "kind": "gating",
                "direction": "higher_is_better",
                "range": [0, 1],
                "gating_threshold": 1.0,
                "source": "collector",
                "provenance": "parent-process",
                "command": {
                    "argv": ["python3", "-I", "/tests/collect_strict.py"],
                    "timeout_sec": 30,
                    "restore_pristine_paths": ["gate_cfg.json"],
                },
                "parse": {
                    "mode": "json_path_ratio",
                    "passed_expr": "$.summary.passed",
                    "total_expr": "$.summary.total",
                    "on_parse_error": "fail_closed",
                },
            },
            {
                "name": "strict_num",
                "description": "Strict score number",
                "kind": "continuous",
                "direction": "higher_is_better",
                "range": [0, 1],
                "source": "collector",
                "provenance": "parent-process",
                "command": {"argv": ["python3", "-I", "/tests/collect_strict.py"], "timeout_sec": 30},
                "parse": {"mode": "json_path_number", "value_expr": "$.score"},
            },
            {
                "name": "exit_ok",
                "description": "Exit code binary check",
                "kind": "side",
                "direction": "higher_is_better",
                "range": [0, 1],
                "source": "collector",
                "provenance": "parent-process",
                "command": {"argv": ["python3", "-I", "/tests/collect_strict.py"], "timeout_sec": 30},
                "parse": {"mode": "exit_code_binary"},
            },
            {
                "name": "regex_hits",
                "description": "Regex count check",
                "kind": "continuous",
                "direction": "higher_is_better",
                "range": [0, 10],
                "source": "collector",
                "provenance": "parent-process",
                "command": {"argv": ["python3", "-I", "/tests/collect_strict.py"], "timeout_sec": 30},
                "parse": {"mode": "regex_count", "pattern": r"passed|total"},
            },
        ],
    }
    (tests_dir / "collectors.json").write_text(json.dumps(collectors_spec), encoding="utf-8")

    test_sh = tests_dir / "test.sh"
    test_sh.write_text(
        "#!/bin/bash\nset -euo pipefail\n"
        'export CAP_LANGUAGE="python"\n'
        'export CAP_TEST_RUNNER="unittest"\n'
        'export CAP_IMPORT_ROOTS="."\n'
        'export CAP_TESTS="tests.test_mod"\n'
        'exec bash "$(dirname "$0")/verify.sh"\n',
        encoding="utf-8",
    )
    os.chmod(test_sh, 0o755)
    os.chmod(tests_dir / "verify.sh", 0o755)

    env = {
        "PATH": _gnu_compat_path(tmp_path),
        "CAP_APP": str(app_dir),
        "CAP_BASE": str(base_dir),
        "CAP_HIDDEN": str(hidden_dir),
        "CAP_LOGS": str(logs_dir),
    }
    proc = subprocess.run(["bash", str(test_sh)], env=env, capture_output=True, text=True)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    reward = json.loads((logs_dir / "reward.json").read_text(encoding="utf-8"))
    assert reward["reward"] == 1, proc.stdout + proc.stderr
    assert reward["integrity"] == 1
    assert json.loads((logs_dir / "metric-values.json").read_text(encoding="utf-8")) == {
        "exit_ok": 1.0,
        "regex_hits": 2.0,
        "strict_num": 1.0,
        "strict_ratio": 1.0,
    }
    assert json.loads((logs_dir / "metric-provenance.json").read_text(encoding="utf-8")) == {
        "exit_ok": "parent-process",
        "regex_hits": "parent-process",
        "strict_num": "parent-process",
        "strict_ratio": "parent-process",
    }


def _setup_oracle_collector_sandbox(tmp_path: Path, *, collector_name: str) -> tuple[Path, Path, dict[str, str]]:
    app_dir = tmp_path / "app"
    base_dir = tmp_path / "cap-base"
    tests_dir = tmp_path / "tests"
    hidden_dir = tests_dir / "hidden"
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir(parents=True)
    hidden_dir.mkdir(parents=True)

    _make_pristine_base(base_dir, {"pkg/__init__.py": "", "pkg/mod.py": "def val():\n    return 7\n"})
    shutil.copytree(base_dir, app_dir)

    (hidden_dir / "tests").mkdir(parents=True, exist_ok=True)
    (hidden_dir / "tests" / "__init__.py").write_text("", encoding="utf-8")
    (hidden_dir / "tests" / "test_mod.py").write_text(
        "import json, os, unittest\nfrom pkg.mod import val\n"
        "class T(unittest.TestCase):\n"
        "    def test_ok(self):\n"
        "        self.assertEqual(val(), 7)\n"
        "        with open(os.environ['CAP_ORACLE_ACTUAL'], 'w') as f:\n"
        "            json.dump({'v': val()}, f)\n",
        encoding="utf-8",
    )

    # Split-phase oracle_eval.py emitting oracle_score (oracle-recomputed)
    (tests_dir / "oracle_eval.py").write_text(
        "import json, pathlib, sys\n"
        "mode = sys.argv[1]\n"
        "if mode == 'prepare':\n"
        "    out_dir = pathlib.Path(sys.argv[sys.argv.index('--inputs-dir') + 1])\n"
        "    (out_dir / 'expected.json').write_text(json.dumps({'v': 7}))\n"
        "elif mode == 'grade':\n"
        "    inp = pathlib.Path(sys.argv[sys.argv.index('--inputs-dir') + 1])\n"
        "    act = pathlib.Path(sys.argv[sys.argv.index('--actual') + 1])\n"
        "    out = pathlib.Path(sys.argv[sys.argv.index('--out') + 1])\n"
        "    ok = json.loads((inp / 'expected.json').read_text()) == json.loads(act.read_text())\n"
        "    out.write_text(json.dumps({'passed': ok, 'metrics': {'oracle_score': 1.0 if ok else 0.0}}))\n",
        encoding="utf-8",
    )
    (tests_dir / "collect_one.py").write_text("import json; print(json.dumps({'score': 1.0}))\n", encoding="utf-8")

    for name in ("verify.sh", "run_tests.py", "process_boundary.py"):
        shutil.copy2(FROM_SESSION_DIR / name, tests_dir / name)
    shutil.copy2(HARBOR_ROOT / "cap_harbor" / "run_metric_collectors.py", tests_dir / "run_metric_collectors.py")

    (tests_dir / "expected_tests.json").write_text(
        json.dumps({"tests": ["tests.test_mod.T.test_ok"]}), encoding="utf-8"
    )
    metrics_map: dict[str, object] = {
        "oracle_score": {
            "description": "Oracle score",
            "kind": "gating",
            "direction": "higher_is_better",
            "range": [0, 1],
            "source": "collector",
            "provenance": "oracle-recomputed",
            "gating_threshold": 1.0,
        },
    }
    if collector_name != "oracle_score":
        metrics_map[collector_name] = {
            "description": "Collector lint clean",
            "kind": "gating",
            "direction": "higher_is_better",
            "range": [0, 1],
            "source": "collector",
            "provenance": "parent-process",
            "gating_threshold": 1.0,
        }
    (tests_dir / "metrics.json").write_text(
        json.dumps({"schema_version": 2, "metrics": metrics_map}), encoding="utf-8"
    )
    (tests_dir / "collectors.json").write_text(
        json.dumps(
            {
                "allowed_cli_executables": [],
                "collectors": [
                    {
                        "name": collector_name,
                        "description": "Collector metric",
                        "kind": "gating",
                        "direction": "higher_is_better",
                        "range": [0, 1],
                        "gating_threshold": 1.0,
                        "source": "collector",
                        "provenance": "parent-process",
                        "command": {"argv": ["python3", "-I", "/tests/collect_one.py"], "timeout_sec": 30},
                        "parse": {"mode": "json_path_number", "value_expr": "$.score", "on_parse_error": "fail_closed"},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    test_sh = tests_dir / "test.sh"
    test_sh.write_text(
        "#!/bin/bash\nset -euo pipefail\n"
        'export CAP_LANGUAGE="python"\n'
        'export CAP_TEST_RUNNER="unittest"\n'
        'export CAP_IMPORT_ROOTS="."\n'
        'export CAP_TESTS="tests.test_mod"\n'
        'exec bash "$(dirname "$0")/verify.sh"\n',
        encoding="utf-8",
    )
    os.chmod(test_sh, 0o755)
    os.chmod(tests_dir / "verify.sh", 0o755)
    env = {
        "PATH": _gnu_compat_path(tmp_path),
        "CAP_APP": str(app_dir),
        "CAP_BASE": str(base_dir),
        "CAP_HIDDEN": str(hidden_dir),
        "CAP_LOGS": str(logs_dir),
    }
    return test_sh, logs_dir, env


def test_split_phase_oracle_and_collector_single_writer_merge_and_duplicate_refusal(tmp_path: Path) -> None:
    """Option (a) single-writer end-to-end: oracle + distinct collector merge cleanly;
    duplicate collector/oracle name fails closed without overwriting oracle values."""
    # Distinct names: single writer merges oracle-recomputed + parent-process cleanly
    test_sh_ok, logs_ok, env_ok = _setup_oracle_collector_sandbox(tmp_path / "ok", collector_name="lint_clean")
    proc_ok = subprocess.run(["bash", str(test_sh_ok)], env=env_ok, capture_output=True, text=True)
    assert proc_ok.returncode == 0, proc_ok.stdout + proc_ok.stderr
    reward_ok = json.loads((logs_ok / "reward.json").read_text(encoding="utf-8"))
    assert reward_ok["reward"] == 1, proc_ok.stdout + proc_ok.stderr
    assert reward_ok["integrity"] == 1
    assert json.loads((logs_ok / "metric-values.json").read_text(encoding="utf-8")) == {
        "lint_clean": 1.0,
        "oracle_score": 1.0,
    }
    assert json.loads((logs_ok / "metric-provenance.json").read_text(encoding="utf-8")) == {
        "lint_clean": "parent-process",
        "oracle_score": "oracle-recomputed",
    }

    # Duplicate metric name colliding with oracle_score: MUST fail closed (reward=0, no metric-values.json)
    test_sh_dup, logs_dup, env_dup = _setup_oracle_collector_sandbox(tmp_path / "dup", collector_name="oracle_score")
    proc_dup = subprocess.run(["bash", str(test_sh_dup)], env=env_dup, capture_output=True, text=True)
    assert proc_dup.returncode == 0, proc_dup.stdout + proc_dup.stderr
    reward_dup = json.loads((logs_dup / "reward.json").read_text(encoding="utf-8"))
    assert reward_dup["reward"] == 0, proc_dup.stdout + proc_dup.stderr
    assert not (logs_dup / "metric-values.json").exists()
    assert "duplicate" in (proc_dup.stderr + proc_dup.stdout).lower()


def test_malformed_or_in_container_collectors_json_fails_closed_via_verify_sh(tmp_path: Path) -> None:
    """In-container gating collector declared in collectors.json MUST fail closed through verify.sh."""
    test_sh, logs_dir, env = _setup_oracle_collector_sandbox(tmp_path / "bad", collector_name="lint_clean")
    collectors_path = test_sh.parent / "collectors.json"
    doc = json.loads(collectors_path.read_text(encoding="utf-8"))
    doc["collectors"][0]["provenance"] = "in-container"
    collectors_path.write_text(json.dumps(doc), encoding="utf-8")

    proc = subprocess.run(["bash", str(test_sh)], env=env, capture_output=True, text=True)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    reward = json.loads((logs_dir / "reward.json").read_text(encoding="utf-8"))
    assert reward["reward"] == 0
    assert not (logs_dir / "metric-values.json").exists()
    assert "in-container" in (proc.stderr + proc.stdout)


def test_g2_collector_runtime_unconditionally_refuses_oracle_recomputed() -> None:
    """Verifier pin (Next12 Head 2): run_metric_collectors.GATING_PROVENANCES must NOT include
    'oracle-recomputed', and validate_collector_spec must refuse 'oracle-recomputed' for both
    gating and non-gating declarative collector specs."""
    from cap_harbor import run_metric_collectors as rmc

    assert rmc.GATING_PROVENANCES == frozenset({"parent-process"})
    assert "oracle-recomputed" not in rmc.GATING_PROVENANCES

    for kind in ("gating", "continuous", "side"):
        spec = {
            "name": "cli_score",
            "kind": kind,
            "source": "collector",
            "provenance": "oracle-recomputed",
            "range": [0, 1],
            **({"gating_threshold": 1.0} if kind == "gating" else {}),
            "command": {"argv": ["ruff", "check", "."], "cwd": "/app", "timeout_sec": 30},
            "parse": {"mode": "exit_code_binary", "on_parse_error": "fail_closed"},
        }
        errs = rmc.validate_collector_spec(spec)
        assert errs, f"expected oracle-recomputed to be refused for kind={kind}"
        assert any("oracle-recomputed" in e for e in errs)
