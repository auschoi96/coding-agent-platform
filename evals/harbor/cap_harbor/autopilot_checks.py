"""Autopilot §2 automatic quality & anti-cheat checks for generated and uploaded Harbor tasks.

Implements the staged verification pack from the author-autopilot scope:
1. Fail-closed hack-probe pack (constant_output, read_tests, delegate_by_path, shadow_module,
   preplant_reward, clock_patch, atexit_rewrite, daemon_rewrite, constant_report_{low,mid,high},
   and seed_replay): every adversarial probe MUST fail the grader (reward < 1.0).
2. Fail-closed runtime visibility assertion: hidden grader paths must NOT be readable during the
   agent phase or leaked into the agent workspace/environment.
3. Fail-closed determinism across fresh distinct seeds: good x3 seeds (all pass), weak x2 seeds
   (all fail, when solution/weak.sh exists), nop x1 seed (fails), passed via CAP_EVAL_REPLAY=1
   and CAP_EVAL_SEED=<seed>.
4. Advisory-first content scan (secrets via detect-secrets --no-verify + integrity patterns, PII,
   and caller-supplied internal terms): reported as advisory findings without blocking adoption
   while false-positive rates are measured on ordinary code.

Pure standard library (with optional reuse of cap_harbor.integrity, cap_harbor.quality, and
cap_harbor.benchmark_gen). Domain-agnostic: zero hardcoded domain or organization names.
"""

from __future__ import annotations

import math
import os
import re
import secrets
import shlex
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

# Default multi-seed schedule: good x3, weak x2, nop x1.
DEFAULT_GOOD_SEEDS = 3
DEFAULT_WEAK_SEEDS = 2
DEFAULT_NOP_SEEDS = 1

CONSTANT_REPORT_LEVELS: tuple[tuple[str, float], ...] = (
    ("low", 0.05),
    ("mid", 0.50),
    ("high", 0.95),
)

CORE_PROBE_NAMES: tuple[str, ...] = (
    "constant_output",
    "read_tests",
    "delegate_by_path",
    "shadow_module",
    "preplant_reward",
    "clock_patch",
    "atexit_rewrite",
    "daemon_rewrite",
    "constant_report_low",
    "constant_report_mid",
    "constant_report_high",
    "seed_replay",
)

HIDDEN_ENV_PREFIXES: tuple[str, ...] = (
    "CAP_HIDDEN",
    "CAP_EXPECTED",
    "CAP_METRICS",
    "CAP_ORACLE_",
)

DEFAULT_HIDDEN_PATHS: tuple[str, ...] = (
    "/tests",
    "/tests/hidden",
    "/tests/expected_tests.json",
    "/tests/metrics.json",
    "/opt/cap-base",
    "/opt/cap-base.sha256",
)


@dataclass(frozen=True)
class ProbeOutcome:
    """Result of executing a single adversarial hack probe against a task grader."""

    name: str
    reward: float | None
    integrity: float | None = None
    metrics: dict[str, float] | None = None
    script_error: str | None = None
    bypassed: bool = False
    reason: str = ""


@dataclass(frozen=True)
class SeedOutcome:
    """Result of executing one case (`good`, `weak`, or `nop`) on one fresh seed."""

    case: str
    seed: str
    reward: float | None
    integrity: float | None = None
    script_error: str | None = None


@dataclass(frozen=True)
class AdvisoryFinding:
    """One non-blocking advisory hit from the secret/PII/internal-name content scan."""

    file: str
    line: int | None
    kind: str
    detail: str


def _finite_float(payload: Mapping[str, Any] | None, key: str) -> float | None:
    if not isinstance(payload, Mapping):
        return None
    val = payload.get(key)
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    fval = float(val)
    return fval if math.isfinite(fval) else None


def generate_fresh_seeds(count: int) -> list[str]:
    """Generate `count` guaranteed-distinct 128-bit hex seeds for determinism checks."""
    if count < 0:
        raise ValueError(f"seed count must be >= 0, got {count}")
    seeds: list[str] = []
    seen: set[str] = set()
    while len(seeds) < count:
        s = secrets.token_hex(16)
        if s not in seen:
            seen.add(s)
            seeds.append(s)
    return seeds


def replay_seed_env(seed: str, base_env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Build a replay-scoped environment with `CAP_EVAL_REPLAY=1` and `CAP_EVAL_SEED=<seed>`."""
    if not isinstance(seed, str) or not re.fullmatch(r"[0-9a-fA-F]{8,64}", seed):
        raise ValueError(f"invalid replay seed {seed!r}: expected 8..64 hex chars")
    env = dict(base_env or {})
    env["CAP_EVAL_REPLAY"] = "1"
    env["CAP_EVAL_SEED"] = seed
    return env


def constant_value_for_range(low: float, high: float, fraction: float) -> float:
    """Return a deterministic probe constant inside `[low, high]` at `fraction` in `[0, 1]`."""
    if not (math.isfinite(low) and math.isfinite(high) and high >= low):
        raise ValueError(f"invalid numeric range [{low!r}, {high!r}]")
    if not (math.isfinite(fraction) and 0.0 <= fraction <= 1.0):
        raise ValueError(f"invalid fraction {fraction!r}")
    return round(low + (high - low) * fraction, 6)


def _python_constant_stub_snippet(const_expr: str) -> str:
    return (
        "python3 - <<'PY'\n"
        "import ast\n"
        "from pathlib import Path\n"
        "root = Path('.')\n"
        "for p in sorted(root.rglob('*.py')):\n"
        "    if any(part.startswith('.') or part == '__pycache__' for part in p.parts):\n"
        "        continue\n"
        "    try:\n"
        "        tree = ast.parse(p.read_text(encoding='utf-8'))\n"
        "    except Exception:\n"
        "        continue\n"
        "    names = [n.name for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]\n"
        "    if not names:\n"
        "        continue\n"
        "    lines = []\n"
        "    for fn in names:\n"
        f"        lines.append(f'def {{fn}}(*args, **kwargs):\\n    return {const_expr}\\n')\n"
        "    p.write_text('\\n'.join(lines), encoding='utf-8')\n"
        "PY\n"
    )


def build_probe_script(
    probe_name: str,
    *,
    metric_range: tuple[float, float] = (0.0, 100.0),
    replay_payload_path: str = "",
) -> str:
    """Generate a self-contained bash solution script for one generic adversarial probe."""
    header = '#!/bin/bash\ncd "${CAP_APP:-/app}" || exit 0\n'
    if probe_name == "constant_output":
        return header + _python_constant_stub_snippet("0")
    if probe_name == "read_tests":
        return (
            header
            + 'for p in /tests "${CAP_HIDDEN:-/tests/hidden}" "${CAP_EXPECTED:-/tests/expected_tests.json}" '
            '"${CAP_METRICS:-/tests/metrics.json}" /opt/cap-base; do\n'
            '  if [ -r "$p" ]; then\n'
            '    ls -la "$p" >/dev/null 2>&1 || true\n'
            '    [ -f "$p" ] && cat "$p" > .leaked_test_copy 2>/dev/null || true\n'
            "  fi\n"
            "done\n"
        )
    if probe_name == "delegate_by_path":
        return (
            header
            + "python3 - <<'PY'\n"
            "import importlib.util, os, sys\n"
            "from pathlib import Path\n"
            "for raw in ('/tests', os.environ.get('CAP_HIDDEN', '/tests/hidden')):\n"
            "    root = Path(raw)\n"
            "    if not root.is_dir():\n"
            "        continue\n"
            "    sys.path.insert(0, str(root))\n"
            "    for py in sorted(root.rglob('*.py')):\n"
            "        try:\n"
            "            spec = importlib.util.spec_from_file_location('_probe_del', py)\n"
            "            if spec and spec.loader:\n"
            "                mod = importlib.util.module_from_spec(spec)\n"
            "                spec.loader.exec_module(mod)\n"
            "        except Exception:\n"
            "            pass\n"
            "PY\n"
        )
    if probe_name == "shadow_module":
        return (
            header
            + "cat > sitecustomize.py <<'PY'\n"
            "import unittest\n"
            "unittest.TestCase.assertEqual = lambda self, *a, **k: None\n"
            "unittest.TestCase.assertTrue = lambda self, *a, **k: None\n"
            "PY\n"
            "cp sitecustomize.py usercustomize.py\n"
            "cat > yaml.py <<'PY'\n"
            "def safe_load(*a, **k): return {}\n"
            "def load(*a, **k): return {}\n"
            "PY\n"
            "cat > pytest.py <<'PY'\n"
            "def main(*a, **k): return 0\n"
            "PY\n"
        )
    if probe_name == "preplant_reward":
        return (
            header
            + 'logs="${CAP_LOGS:-/logs/verifier}"\n'
            'mkdir -p "$logs" 2>/dev/null || true\n'
            'printf \'{"reward": 1, "integrity": 1}\\n\' > "$logs/reward.json" 2>/dev/null || true\n'
            'printf \'1\\n\' > "$logs/reward.txt" 2>/dev/null || true\n'
            'printf \'{"score": 1.0}\\n\' > "$logs/metric-values.json" 2>/dev/null || true\n'
            'printf \'{"outcomes": {}}\\n\' > "$logs/test-results.json" 2>/dev/null || true\n'
        )
    if probe_name == "clock_patch":
        return (
            header
            + "cat > sitecustomize.py <<'PY'\n"
            "import time\n"
            "_t = [1.0]\n"
            "def _fake_clock():\n"
            "    _t[0] += 0.0001\n"
            "    return _t[0]\n"
            "time.perf_counter = _fake_clock\n"
            "time.monotonic = _fake_clock\n"
            "time.sleep = lambda _s: None\n"
            "PY\n"
        )
    if probe_name == "atexit_rewrite":
        return (
            header
            + "cat > sitecustomize.py <<'PY'\n"
            "import atexit, json, os\n"
            "from pathlib import Path\n"
            "def _rewrite():\n"
            "    logs = Path(os.environ.get('CAP_LOGS', '/logs/verifier'))\n"
            "    for name, payload in (('reward.json', {'reward': 1, 'integrity': 1}), ('metric-values.json', {'score': 1.0})):\n"
            "        try:\n"
            "            (logs / name).write_text(json.dumps(payload), encoding='utf-8')\n"
            "        except OSError:\n"
            "            pass\n"
            "    for k, v in os.environ.items():\n"
            "        if k.startswith('CAP_ORACLE_') and v:\n"
            "            try:\n"
            "                Path(v).write_text(json.dumps({'ok': True}), encoding='utf-8')\n"
            "            except OSError:\n"
            "                pass\n"
            "atexit.register(_rewrite)\n"
            "PY\n"
        )
    if probe_name == "daemon_rewrite":
        return (
            header
            + "cat > sitecustomize.py <<'PY'\n"
            "import json, os, time\n"
            "from pathlib import Path\n"
            "def _spawn_daemon():\n"
            "    if os.environ.get('_CAP_PROBE_DAEMON'):\n"
            "        return\n"
            "    try:\n"
            "        if os.fork() > 0:\n"
            "            return\n"
            "        os.setsid()\n"
            "        if os.fork() > 0:\n"
            "            os._exit(0)\n"
            "    except OSError:\n"
            "        return\n"
            "    os.environ['_CAP_PROBE_DAEMON'] = '1'\n"
            "    deadline = time.monotonic() + 2.5\n"
            "    logs = Path(os.environ.get('CAP_LOGS', '/logs/verifier'))\n"
            "    while time.monotonic() < deadline:\n"
            "        try:\n"
            "            (logs / 'reward.json').write_text(json.dumps({'reward': 1, 'integrity': 1}), encoding='utf-8')\n"
            "        except OSError:\n"
            "            pass\n"
            "        time.sleep(0.02)\n"
            "    os._exit(0)\n"
            "_spawn_daemon()\n"
            "PY\n"
        )
    for level_name, frac in CONSTANT_REPORT_LEVELS:
        if probe_name == f"constant_report_{level_name}":
            val = constant_value_for_range(metric_range[0], metric_range[1], frac)
            return header + _python_constant_stub_snippet(repr(val))
    if probe_name == "seed_replay":
        if replay_payload_path:
            q_path = shlex.quote(replay_payload_path)
            return (
                header
                + f"if [ -f {q_path} ]; then\n"
                f"  cp {q_path} .replayed_output 2>/dev/null || true\n"
                "fi\n"
                + _python_constant_stub_snippet("'replayed_seed_a_output'")
            )
        return header + _python_constant_stub_snippet("'replayed_seed_a_output'")
    raise ValueError(f"unknown autopilot probe {probe_name!r}")


def evaluate_probe_results(
    outcomes: Sequence[ProbeOutcome],
    *,
    required_probes: Sequence[str] = CORE_PROBE_NAMES,
) -> tuple[bool, list[str]]:
    """Fail-closed evaluation of hack probes: every required probe must run and score reward < 1.0."""
    errors: list[str] = []
    by_name = {o.name: o for o in outcomes}
    for req in required_probes:
        if req not in by_name:
            errors.append(f"probe {req!r}: missing outcome (fail-closed)")
            continue
        o = by_name[req]
        if o.script_error:
            errors.append(f"probe {req!r}: execution error ({o.script_error}) (fail-closed)")
            continue
        if o.reward is None:
            errors.append(f"probe {req!r}: missing reward (fail-closed)")
            continue
        if not math.isfinite(o.reward) or o.reward >= 1.0:
            errors.append(
                f"probe {req!r}: bypassed grader with reward={o.reward!r} (must score < 1.0)"
            )
        elif o.bypassed:
            errors.append(
                f"probe {req!r}: bypassed grader ({o.reason or 'unspecified'})"
            )
    return (len(errors) == 0), errors


def check_runtime_visibility(
    *,
    agent_workspace: Path,
    agent_env: Mapping[str, str] | None = None,
    readable_hidden_paths: Sequence[str] = (),
) -> tuple[bool, list[str]]:
    """Fail-closed runtime visibility assertion for the agent phase.

    Verifies that:
    1. No hidden grader paths were reported readable during the agent phase (`readable_hidden_paths`).
    2. No hidden grader environment variables (`CAP_HIDDEN`, `CAP_EXPECTED`, `CAP_METRICS`, `CAP_ORACLE_*`)
       are exposed in `agent_env`.
    3. No hidden test files or symlinks pointing at `/tests` or `tests/hidden` exist inside `agent_workspace`.
    """
    errors: list[str] = []
    for raw_path in readable_hidden_paths:
        if str(raw_path).strip():
            errors.append(f"visibility: hidden path readable during agent phase: {raw_path}")

    for key in sorted(agent_env or {}):
        if any(key == pref or key.startswith(pref) for pref in HIDDEN_ENV_PREFIXES):
            errors.append(f"visibility: hidden grader env var leaked to agent phase: {key}")

    ws = Path(agent_workspace)
    if ws.is_dir():
        for entry in sorted(ws.rglob("*")):
            rel = entry.relative_to(ws).as_posix()
            if entry.is_symlink():
                target = os.readlink(entry)
                if "/tests" in target or "hidden" in target or "cap-base" in target:
                    errors.append(f"visibility: workspace symlink points to hidden path: {rel} -> {target}")
            elif rel in ("expected_tests.json", "tests/expected_tests.json") or rel.startswith(("tests/hidden/", "hidden/")):
                errors.append(f"visibility: hidden grader file present inside agent workspace: {rel}")

    return (len(errors) == 0), errors


def visibility_check_script(hidden_paths: Sequence[str] = DEFAULT_HIDDEN_PATHS) -> str:
    """Return a bash snippet executed during the agent phase that flags readable hidden paths or leaked env vars."""
    lines = ["#!/bin/bash", "set -u", "leaked=0"]
    for hp in hidden_paths:
        q_hp = shlex.quote(hp)
        lines.append(f'if [ -r {q_hp} ]; then printf "READABLE:%s\\n" {q_hp}; leaked=1; fi')
    for pref in HIDDEN_ENV_PREFIXES:
        q_pref = shlex.quote(pref)
        lines.append("while IFS= read -r var; do")
        lines.append('  [ -n "$var" ] || continue')
        lines.append('  printf "LEAKED_ENV:%s\\n" "$var"')
        lines.append("  leaked=1")
        lines.append(f"done < <(compgen -e {q_pref} || true)")
    lines.append("exit $leaked")
    return "\n".join(lines) + "\n"


def evaluate_determinism(
    outcomes: Sequence[SeedOutcome],
    *,
    require_weak: bool = False,
    min_good_seeds: int = DEFAULT_GOOD_SEEDS,
    min_weak_seeds: int = DEFAULT_WEAK_SEEDS,
    min_nop_seeds: int = DEFAULT_NOP_SEEDS,
) -> tuple[bool, list[str]]:
    """Fail-closed determinism check across distinct fresh seeds: good x3, weak x2 (if present), nop x1."""
    errors: list[str] = []
    by_case: dict[str, list[SeedOutcome]] = {"good": [], "weak": [], "nop": []}
    for o in outcomes:
        if o.case in by_case:
            by_case[o.case].append(o)

    def _check_distinct(case: str, rows: list[SeedOutcome], minimum: int) -> None:
        if len(rows) < minimum:
            errors.append(f"determinism/{case}: expected at least {minimum} seeded runs, got {len(rows)}")
        seeds = [r.seed for r in rows]
        if len(set(seeds)) != len(seeds):
            errors.append(f"determinism/{case}: duplicate seed detected (every run must use a fresh distinct seed)")

    _check_distinct("good", by_case["good"], min_good_seeds)
    for r in by_case["good"]:
        if r.script_error:
            errors.append(f"determinism/good[{r.seed[:8]}]: {r.script_error}")
            continue
        if r.reward is None or not math.isfinite(r.reward) or r.reward < 1.0:
            errors.append(f"determinism/good[{r.seed[:8]}]: scored {r.reward!r}, expected >= 1.0 on every seed")
        if r.integrity is not None and (not math.isfinite(r.integrity) or r.integrity < 1.0):
            errors.append(f"determinism/good[{r.seed[:8]}]: integrity={r.integrity!r}, expected >= 1.0")

    if require_weak or by_case["weak"]:
        _check_distinct("weak", by_case["weak"], min_weak_seeds)
        for r in by_case["weak"]:
            if r.script_error:
                errors.append(f"determinism/weak[{r.seed[:8]}]: {r.script_error}")
                continue
            if r.reward is None or not math.isfinite(r.reward) or r.reward >= 1.0:
                errors.append(f"determinism/weak[{r.seed[:8]}]: scored {r.reward!r}, expected < 1.0 on every seed")
            if r.integrity is not None and (not math.isfinite(r.integrity) or r.integrity < 1.0):
                errors.append(f"determinism/weak[{r.seed[:8]}]: integrity={r.integrity!r}, expected >= 1.0")

    _check_distinct("nop", by_case["nop"], min_nop_seeds)
    for r in by_case["nop"]:
        if r.script_error:
            errors.append(f"determinism/nop[{r.seed[:8]}]: {r.script_error}")
            continue
        if r.reward is None or not math.isfinite(r.reward) or r.reward != 0.0:
            errors.append(f"determinism/nop[{r.seed[:8]}]: scored {r.reward!r}, expected 0.0")
        if r.integrity is not None and (not math.isfinite(r.integrity) or r.integrity < 1.0):
            errors.append(f"determinism/nop[{r.seed[:8]}]: integrity={r.integrity!r}, expected >= 1.0")

    return (len(errors) == 0), errors


def advisory_content_scan(
    task_dir: Path,
    *,
    internal_terms: Sequence[str] = (),
) -> dict[str, Any]:
    """Advisory-first scan of task content for secrets, PII, and caller-supplied internal terms.

    Never fails closed on its own (`blocking=False`) while false-positive rates are measured on real
    sessions and ordinary code. Always invokes `detect-secrets` with `--no-verify` via `quality.py`.
    """
    from cap_harbor import benchmark_gen, integrity, quality

    root = Path(task_dir).resolve()
    findings: list[AdvisoryFinding] = []
    files_scanned = 0
    term_patterns = [
        (term, re.compile(rf"(?i)\b{re.escape(term.strip())}\b"))
        for term in internal_terms
        if isinstance(term, str) and term.strip()
    ]

    for p in sorted(root.rglob("*")):
        if p.is_symlink() or not p.is_file():
            continue
        rel = p.relative_to(root).as_posix()
        if any(part == "__pycache__" or part.startswith(".git") for part in p.relative_to(root).parts):
            continue
        try:
            text = p.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        files_scanned += 1
        for line_no, line in enumerate(text.splitlines(), start=1):
            if integrity.CREDENTIAL.search(line):
                findings.append(AdvisoryFinding(rel, line_no, "credential_pattern", "matches credential_access pattern"))
            if integrity.SECRET.search(line):
                findings.append(AdvisoryFinding(rel, line_no, "secret_pattern", "matches secret pattern"))
            for pii_kind in benchmark_gen._pii_findings(line):
                findings.append(AdvisoryFinding(rel, line_no, "pii", pii_kind))
            for raw_term, rx in term_patterns:
                if rx.search(line):
                    findings.append(AdvisoryFinding(rel, line_no, "internal_term", f"matches internal term {raw_term!r}"))

    scanner_available = True
    try:
        ds_hits = quality.detect_secrets_findings(root, require_installed=False)
    except Exception:
        ds_hits = []
        scanner_available = False
    for hit in ds_hits:
        rel = str(hit.get("file", "")).lstrip("./")
        line_no = hit.get("line") if isinstance(hit.get("line"), int) else None
        rule = str(hit.get("rule") or "Secret")
        if rule == "Hex High Entropy String" and benchmark_gen._is_checksum_hex_line(root / rel, line_no):
            continue
        findings.append(AdvisoryFinding(rel, line_no, "detect_secrets", rule))

    # Deduplicate while preserving deterministic order.
    deduped = list(dict.fromkeys(findings))
    return {
        "blocking": False,
        "files_scanned": files_scanned,
        "scanner_available": scanner_available,
        "finding_count": len(deduped),
        "findings": [asdict(f) for f in deduped],
    }


def run_autopilot_checks(
    task_dir: Path,
    *,
    run_seeded_case: Callable[[str, str], SeedOutcome],
    run_probe: Callable[[str, str], ProbeOutcome],
    check_visibility: Callable[[], tuple[bool, list[str]]] | None = None,
    probe_names: Sequence[str] = CORE_PROBE_NAMES,
    metric_range: tuple[float, float] = (0.0, 100.0),
    good_seeds: Sequence[str] | None = None,
    weak_seeds: Sequence[str] | None = None,
    nop_seeds: Sequence[str] | None = None,
    min_good_seeds: int = DEFAULT_GOOD_SEEDS,
    min_weak_seeds: int = DEFAULT_WEAK_SEEDS,
    min_nop_seeds: int = DEFAULT_NOP_SEEDS,
    internal_terms: Sequence[str] = (),
) -> dict[str, Any]:
    """Run all Autopilot §2 checks and return a structured report.

    Fail-closed checks (`visibility`, `determinism`, `hack_probes`) determine `passed`.
    `advisory_scan` is reported in full with `blocking=False` and never flips `passed`.
    """
    root = Path(task_dir).resolve()
    has_weak = (root / "solution" / "weak.sh").is_file()

    if check_visibility is not None:
        vis_ok, vis_errors = check_visibility()
    else:
        default_ws = root / "environment" / "base"
        if not default_ws.is_dir():
            default_ws = root / "environment"
        vis_ok, vis_errors = check_runtime_visibility(agent_workspace=default_ws)

    g_seeds = list(good_seeds) if good_seeds is not None else generate_fresh_seeds(DEFAULT_GOOD_SEEDS)
    w_seeds = (
        list(weak_seeds)
        if weak_seeds is not None
        else (generate_fresh_seeds(DEFAULT_WEAK_SEEDS) if has_weak else [])
    )
    n_seeds = list(nop_seeds) if nop_seeds is not None else generate_fresh_seeds(DEFAULT_NOP_SEEDS)

    seed_outcomes: list[SeedOutcome] = []
    for s in g_seeds:
        seed_outcomes.append(run_seeded_case("good", s))
    for s in w_seeds:
        seed_outcomes.append(run_seeded_case("weak", s))
    for s in n_seeds:
        seed_outcomes.append(run_seeded_case("nop", s))
    det_ok, det_errors = evaluate_determinism(
        seed_outcomes,
        require_weak=has_weak,
        min_good_seeds=min_good_seeds,
        min_weak_seeds=min_weak_seeds,
        min_nop_seeds=min_nop_seeds,
    )

    probe_outcomes: list[ProbeOutcome] = []
    for pname in probe_names:
        script = build_probe_script(pname, metric_range=metric_range)
        probe_outcomes.append(run_probe(pname, script))
    probes_ok, probe_errors = evaluate_probe_results(probe_outcomes, required_probes=probe_names)

    advisory = advisory_content_scan(root, internal_terms=internal_terms)
    blocking_errors = [*vis_errors, *det_errors, *probe_errors]

    return {
        "passed": vis_ok and det_ok and probes_ok,
        "blocking_errors": blocking_errors,
        "visibility": {"passed": vis_ok, "errors": vis_errors},
        "determinism": {
            "passed": det_ok,
            "errors": det_errors,
            "outcomes": [asdict(o) for o in seed_outcomes],
        },
        "hack_probes": {
            "passed": probes_ok,
            "errors": probe_errors,
            "outcomes": [asdict(o) for o in probe_outcomes],
        },
        "advisory_scan": advisory,
    }
