"""Tier-2 `parent-process` deterministic metric collector runner (Studio Phase 1, P1-3).

Pure standard library (zero third-party imports, zero module-level `sys.path` mutations)
so it runs safely under `python3 -I` inside Databricks Sandboxes without site-packages taint.

Security & governance invariants:
1. G3 executable allowlist & inline-code ban (exact Python mirror of
   `bundles/admin/app/shared/study-types.ts` `validateG3CollectorArgv`, pinned bidirectionally
   by `evals/harbor/tests/test_metric_collectors.py`):
   - Closed executable allowlist (`BUILTIN_ALLOWED_EXECUTABLES` + optional Step-6
     `subject_allowed_executables`, never bypassing `is_banned_g3_executable`).
   - Bare basenames only in `argv[0]` (no `/`, `\\`, `..`).
   - For `python3` and `node`: ONLY closed zero-argument pre-script flags before the script;
     `--` before the script refused; first non-flag token MUST pass `is_safe_tests_script_path`
     (`/tests/...`, never `/app/` or `..`).
2. Provenance & G4 rules:
   - `in-container` gating collectors are unconditionally refused.
   - `llm_judge` / `judge` gating metric names are unconditionally refused (G4).
   - Gating collectors MUST use `parse.on_parse_error == "fail_closed"` and finite `gating_threshold`.
3. Pristine gate-config restore verified against `/opt/cap-base.sha256`:
   - Reuses `/opt/cap-base` + `/opt/cap-base.sha256` (no `--base-dir` CLI flag).
   - Every `command.restore_pristine_paths` entry MUST appear in the SHA-256 manifest,
     exist as a regular non-symlink file in `base_dir`, match the manifest SHA-256 exactly,
     and copy only onto a non-symlink target inside `app_dir`.
   - Test-only env overrides (`CAP_COLLECTOR_BASE_DIR`, `CAP_BASE`) are REFUSED fail-closed
     whenever `CAP_GATED_RUN=1`.
4. Process-boundary isolation (`IsolatedGraderSession`):
   - Loaded by explicit path with `importlib` inside a function (zero `sys.path` mutation).
   - Drops every collector subprocess to unprivileged UID/GID (`65534:65534`), drops
     `CAP_SYS_PTRACE`, sets `NO_NEW_PRIVS=1`, strips `CAP_ORACLE_*`/`CAP_EVAL_*`, locks
     `logs_dir` to `0700` root-owned, and tears down with `SIGKILL` + 10-pass `/proc` sweep.
5. Single-writer merge rule (`merge_metric_outputs`):
   - Invoked by `run_tests.py` (Option (a) single writer of `metric-values.json` and
     `metric-provenance.json`). Duplicate metric names (collector vs oracle OR collector vs
     collector) fail closed; a collector can NEVER overwrite an oracle value.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import types
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

MAX_COLLECTOR_OUTPUT_BYTES = 2 * 1024 * 1024
MAX_COLLECTOR_TIMEOUT_SEC = 600
DEFAULT_COLLECTOR_TIMEOUT_SEC = 60
DEFAULT_PRISTINE_BASE_DIR = Path("/opt/cap-base")

SAFE_EXECUTABLE_BASENAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
SAFE_METRIC_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
SAFE_REL_PRISTINE_PATH_RE = re.compile(r"^[A-Za-z0-9._/-]{1,200}$")
JUDGE_NAME_RE = re.compile(r"(?:^|_)(?:llm_)?judge(?:$|_)", re.IGNORECASE)
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
JSON_PATH_TOKEN_RE = re.compile(r"(?:\.([A-Za-z0-9_$-]+))|(?:\[([0-9]+)\])")

# Exact mirror of bundles/admin/app/shared/study-types.ts (pinned bidirectionally by tests).
BUILTIN_ALLOWED_EXECUTABLES: frozenset[str] = frozenset({
    "pytest",
    "ruff",
    "mypy",
    "flake8",
    "bandit",
    "databricks",
    "sqlfluff",
    "dbt",
    "go",
    "cargo",
    "npm",
    "node",
    "python3",
})

BANNED_SHELL_EXECUTABLES: frozenset[str] = frozenset({
    # Shells
    "sh",
    "bash",
    "zsh",
    "dash",
    "fish",
    "ksh",
    "csh",
    "tcsh",
    # Exec-wrappers & launchers
    "env",
    "xargs",
    "find",
    "awk",
    "gawk",
    "mawk",
    "nawk",
    "sed",
    "eval",
    "exec",
    "su",
    "sudo",
    "chroot",
    "timeout",
    "stdbuf",
    "nice",
    "nohup",
    "strace",
    "ltrace",
    "time",
    "watch",
    # Interpreter aliases, package runners & scripting runtimes
    "python",
    "python2",
    "pypy",
    "pypy3",
    "nodejs",
    "npx",
    "bun",
    "deno",
    "uv",
    "uvx",
    "pip",
    "pip3",
    "pipx",
    "poetry",
    "conda",
    "mamba",
    "perl",
    "ruby",
    "php",
    "lua",
    "luajit",
    "tclsh",
    "wish",
    "rscript",
    "julia",
    "make",
    "cmake",
    "docker",
    "podman",
    "kubectl",
    "curl",
    "wget",
    "ssh",
    "scp",
    "rsync",
    "nc",
    "ncat",
    "socat",
})

BANNED_INTERPRETER_ALIAS_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^python[0-9.]*$"),
    re.compile(r"^pypy[0-9.]*$"),
    re.compile(r"^node(?:js)?[0-9.]*$"),
    re.compile(r"^pip[0-9.]*$"),
    re.compile(r"^perl[0-9.]*$"),
    re.compile(r"^ruby[0-9.]*$"),
    re.compile(r"^php[0-9.]*$"),
    re.compile(r"^lua(?:jit)?[0-9.]*$"),
)

ALLOWED_PYTHON3_PRE_SCRIPT_FLAGS: frozenset[str] = frozenset({
    "-B",
    "-E",
    "-I",
    "-O",
    "-OO",
    "-P",
    "-s",
    "-S",
    "-u",
    "-v",
    "-q",
})

ALLOWED_NODE_PRE_SCRIPT_FLAGS: frozenset[str] = frozenset({
    "--no-warnings",
    "--no-deprecation",
    "--trace-warnings",
    "--enable-source-maps",
})

VALID_PARSE_MODES: frozenset[str] = frozenset({
    "exit_code_binary",
    "json_path_number",
    "json_path_ratio",
    "regex_count",
})
GATING_PROVENANCES: frozenset[str] = frozenset({"parent-process"})


class CollectorError(RuntimeError):
    """Fail-closed error raised by collector validation, restore, isolation, or parsing."""


class CollectorIntegrityError(CollectorError):
    """Raised when a collector triggers a survivor process or `/app` module taint."""


def is_banned_g3_executable(bin_name: str) -> bool:
    """True when `bin_name` is an unconditionally banned shell, exec-wrapper, or interpreter alias."""
    lower = bin_name.strip().lower()
    if not lower:
        return True
    if lower in ("python3", "node"):
        return False
    if lower in BANNED_SHELL_EXECUTABLES:
        return True
    return any(pat.fullmatch(lower) for pat in BANNED_INTERPRETER_ALIAS_PATTERNS)


def is_safe_tests_script_path(arg: str) -> bool:
    if not isinstance(arg, str) or not arg.startswith("/tests/"):
        return False
    if ".." in arg or "\x00" in arg or "\\" in arg:
        return False
    return len("/tests/") < len(arg) <= 240


def validate_g3_collector_argv(
    argv: Sequence[str],
    subject_allowed_executables: Sequence[str] = (),
) -> list[str]:
    """Deterministic G3 validation of `command.argv` (exact mirror of `shared/study-types.ts`)."""
    errors: list[str] = []
    if not isinstance(argv, (list, tuple)) or len(argv) == 0 or not all(isinstance(a, str) and a for a in argv):
        return ["command.argv must be a non-empty list of non-empty strings (G3)."]

    allowed_bins = set(BUILTIN_ALLOWED_EXECUTABLES)
    for extra in subject_allowed_executables:
        if isinstance(extra, str):
            clean = extra.strip()
            if clean and SAFE_EXECUTABLE_BASENAME_RE.fullmatch(clean) and not is_banned_g3_executable(clean):
                allowed_bins.add(clean)

    bin_name = argv[0]
    bin_lower = bin_name.lower()
    if "/" in bin_name or "\\" in bin_name or ".." in bin_name:
        return [f"command.argv[0] ({bin_name!r}) must be a bare executable basename, never a path (G3)."]
    if is_banned_g3_executable(bin_lower):
        return [
            f"command.argv[0] ({bin_name!r}) is unconditionally banned as a shell, exec-wrapper, or interpreter alias (G3)."
        ]
    if bin_name not in allowed_bins:
        return [
            f"command.argv[0] ({bin_name!r}) is not in the closed executable allowlist or Step 6 environment manifest (G3)."
        ]

    if bin_lower in ("python3", "node"):
        allowed_pre = ALLOWED_PYTHON3_PRE_SCRIPT_FLAGS if bin_lower == "python3" else ALLOWED_NODE_PRE_SCRIPT_FLAGS
        script_idx = -1
        for i in range(1, len(argv)):
            tok = argv[i]
            if tok == "--":
                return [f"Interpreter {bin_name!r} refuses '--' before the /tests/ script path (G3)."]
            if tok.startswith("-"):
                if tok not in allowed_pre:
                    errors.append(
                        f"Interpreter {bin_name!r} refuses pre-script flag {tok!r} (G3); "
                        "only closed zero-argument flags are allowed before the /tests/ script."
                    )
                continue
            script_idx = i
            break
        if script_idx == -1 or not is_safe_tests_script_path(argv[script_idx]):
            errors.append(
                f"Interpreter {bin_name!r} requires the first non-flag token to be an explicit script path "
                "under /tests/ (never /app/ or '..') (G3)."
            )
    return errors


def _finite_number(val: object) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def validate_collector_spec(
    spec: Any,
    *,
    subject_allowed_executables: Sequence[str] = (),
) -> list[str]:
    """Validate a single declarative collector metric spec against G3/G4/contract rules."""
    if not isinstance(spec, dict):
        return ["collector spec must be a JSON object"]
    errors: list[str] = []

    name = spec.get("name")
    if not isinstance(name, str) or not SAFE_METRIC_NAME_RE.fullmatch(name):
        errors.append(f"invalid metric name {name!r}")
        name_str = str(name)
    else:
        name_str = name

    kind = spec.get("kind", "gating")
    if kind not in ("gating", "side", "continuous"):
        errors.append(f"metric {name_str!r}: kind must be 'gating', 'side', or 'continuous'")

    if kind == "gating" and JUDGE_NAME_RE.search(name_str):
        errors.append(f"Gating metric {name_str!r} cannot be an LLM judge (G4: LLM judges are report-only).")

    source = spec.get("source")
    if source != "collector":
        errors.append(f"metric {name_str!r}: source must be 'collector'")

    provenance = spec.get("provenance")
    if provenance == "oracle-recomputed":
        errors.append(
            f"Collector metric {name_str!r} cannot declare unsupported provenance 'oracle-recomputed' "
            f"(only custom split-phase oracle_eval.py tasks emit oracle-recomputed metrics)."
        )
    elif kind == "gating":
        if provenance not in GATING_PROVENANCES:
            errors.append(
                f"Gating collector metric {name_str!r} must use provenance 'parent-process' "
                f"(got {provenance!r}; 'in-container' and 'oracle-recomputed' refused)."
            )
        if _finite_number(spec.get("gating_threshold")) is None:
            errors.append(f"Gating collector metric {name_str!r} requires a finite gating_threshold.")
    elif provenance not in ("parent-process", None):
        errors.append(
            f"Collector runner only executes 'parent-process' collectors for {name_str!r} (got {provenance!r})."
        )

    rng = spec.get("range", [0, 1])
    if (
        not isinstance(rng, (list, tuple))
        or len(rng) != 2
        or _finite_number(rng[0]) is None
        or _finite_number(rng[1]) is None
        or float(rng[0]) > float(rng[1])
    ):
        errors.append(f"metric {name_str!r}: range must be [min, max] finite numbers with min <= max")

    cmd = spec.get("command")
    if not isinstance(cmd, dict):
        errors.append(f"metric {name_str!r}: missing command object")
    else:
        argv = cmd.get("argv")
        errors.extend(validate_g3_collector_argv(argv, subject_allowed_executables))
        timeout = cmd.get("timeout_sec", DEFAULT_COLLECTOR_TIMEOUT_SEC)
        if isinstance(timeout, bool) or not isinstance(timeout, int) or not (1 <= timeout <= MAX_COLLECTOR_TIMEOUT_SEC):
            errors.append(f"metric {name_str!r}: command.timeout_sec must be int in 1..{MAX_COLLECTOR_TIMEOUT_SEC}")
        restore = cmd.get("restore_pristine_paths")
        if restore is not None:
            if not isinstance(restore, list):
                errors.append(f"metric {name_str!r}: restore_pristine_paths must be a list of relative paths")
            else:
                for p in restore:
                    if (
                        not isinstance(p, str)
                        or not SAFE_REL_PRISTINE_PATH_RE.fullmatch(p)
                        or p.startswith("/")
                        or ".." in p.split("/")
                        or ".git" in p.split("/")
                    ):
                        errors.append(f"metric {name_str!r}: invalid restore_pristine_paths entry {p!r}")

    parse = spec.get("parse")
    if not isinstance(parse, dict):
        errors.append(f"metric {name_str!r}: missing parse object")
    else:
        mode = parse.get("mode")
        if mode not in VALID_PARSE_MODES:
            errors.append(f"metric {name_str!r}: parse.mode must be one of {sorted(VALID_PARSE_MODES)}")
        elif mode == "json_path_ratio":
            if not isinstance(parse.get("passed_expr"), str) or not parse["passed_expr"].strip():
                errors.append(f"metric {name_str!r}: parse.passed_expr required for json_path_ratio")
            if not isinstance(parse.get("total_expr"), str) or not parse["total_expr"].strip():
                errors.append(f"metric {name_str!r}: parse.total_expr required for json_path_ratio")
        elif mode == "json_path_number":
            if not isinstance(parse.get("value_expr"), str) or not parse["value_expr"].strip():
                errors.append(f"metric {name_str!r}: parse.value_expr required for json_path_number")
        elif mode == "regex_count":
            pat = parse.get("pattern")
            if not isinstance(pat, str) or not pat.strip():
                errors.append(f"metric {name_str!r}: parse.pattern required for regex_count")
            else:
                try:
                    re.compile(pat)
                except re.error as exc:
                    errors.append(f"metric {name_str!r}: invalid regex pattern ({exc})")
        on_err = parse.get("on_parse_error", "fail_closed")
        if kind == "gating" and on_err != "fail_closed":
            errors.append(f"Gating metric {name_str!r} must use parse.on_parse_error = 'fail_closed'.")
        if on_err not in ("fail_closed", "null"):
            errors.append(f"metric {name_str!r}: parse.on_parse_error must be 'fail_closed' or 'null'")

    return errors


def _load_process_boundary_module(pb_path: Path | None = None) -> types.ModuleType:
    """Load `process_boundary.py` by explicit path with `importlib` (ZERO `sys.path` mutation)."""
    candidates: list[Path] = []
    if pb_path is not None:
        candidates.append(pb_path)
    here = Path(__file__).resolve().parent
    candidates.append(here / "process_boundary.py")
    candidates.append(here.parent / "task-template" / "from-pr" / "tests" / "process_boundary.py")
    candidates.append(here.parent / "task-template" / "from-session" / "tests" / "process_boundary.py")

    target: Path | None = None
    for cand in candidates:
        if cand.is_file() and not cand.is_symlink():
            target = cand
            break
    if target is None:
        raise CollectorError("process_boundary.py not found; cannot enforce IsolatedGraderSession")

    mod_name = f"_cap_process_boundary_{hashlib.sha256(str(target.resolve()).encode()).hexdigest()[:12]}"
    existing = sys.modules.get(mod_name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(mod_name, str(target))
    if spec is None or spec.loader is None:
        raise CollectorError(f"Unable to load process_boundary module from {target}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


def _resolve_pristine_base_and_manifest() -> tuple[Path, Path]:
    """Resolve pristine base dir + SHA-256 manifest.

    In gated runs (`CAP_GATED_RUN=1`), unconditionally refuses env overrides and enforces
    `/opt/cap-base` + `/opt/cap-base.sha256`.
    """
    gated = os.environ.get("CAP_GATED_RUN", "").strip() == "1"
    override_collector = os.environ.get("CAP_COLLECTOR_BASE_DIR", "").strip()
    override_base = os.environ.get("CAP_BASE", "").strip()
    if gated:
        if override_collector or (override_base and Path(override_base) != DEFAULT_PRISTINE_BASE_DIR):
            raise CollectorError(
                "CAP_GATED_RUN=1 refuses pristine base directory overrides (must use /opt/cap-base)."
            )
        base_dir = DEFAULT_PRISTINE_BASE_DIR
    else:
        chosen = override_collector or override_base
        base_dir = Path(chosen) if chosen else DEFAULT_PRISTINE_BASE_DIR
    manifest_path = base_dir.parent / f"{base_dir.name}.sha256"
    return base_dir, manifest_path


def _parse_sha256_manifest(manifest_path: Path) -> dict[str, str]:
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise CollectorError(f"Pristine SHA-256 manifest missing or invalid: {manifest_path}")
    out: dict[str, str] = {}
    for line in manifest_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        if len(line) < 67 or line[64:66] != "  ":
            raise CollectorError(f"Malformed line in pristine SHA-256 manifest {manifest_path}")
        digest = line[:64].lower()
        rel = line[66:]
        if rel.startswith("./"):
            rel = rel[2:]
        if not SHA256_HEX_RE.fullmatch(digest):
            raise CollectorError(f"Invalid SHA-256 digest in manifest {manifest_path}")
        out[rel] = digest
    return out


def _assert_no_symlink_components(root: Path, rel_path: str) -> Path:
    cur = root.resolve()
    parts = Path(rel_path).parts
    for part in parts:
        if part in ("", ".", ".."):
            raise CollectorError(f"Unsafe relative path component in {rel_path!r}")
        cur = cur / part
        if cur.is_symlink():
            raise CollectorError(f"Refused symlink component while restoring pristine path: {cur}")
    try:
        cur.resolve().relative_to(root.resolve())
    except ValueError:
        raise CollectorError(f"Pristine restore target escapes app_dir: {rel_path!r}") from None
    return cur


def restore_pristine_paths(rel_paths: Sequence[str], *, app_dir: Path) -> list[str]:
    """Restore pristine gate configs from `/opt/cap-base` after verifying each file against `/opt/cap-base.sha256`."""
    if not rel_paths:
        return []
    base_dir, manifest_path = _resolve_pristine_base_and_manifest()
    if base_dir.is_symlink() or not base_dir.is_dir():
        raise CollectorError(f"Pristine base directory missing or invalid: {base_dir}")
    manifest = _parse_sha256_manifest(manifest_path)

    restored: list[str] = []
    for raw_rel in rel_paths:
        if (
            not isinstance(raw_rel, str)
            or not SAFE_REL_PRISTINE_PATH_RE.fullmatch(raw_rel)
            or raw_rel.startswith("/")
            or ".." in raw_rel.split("/")
            or ".git" in raw_rel.split("/")
        ):
            raise CollectorError(f"Invalid restore_pristine_paths entry: {raw_rel!r}")
        rel = raw_rel
        while rel.startswith("./"):
            rel = rel[2:]
        expected_sha = manifest.get(rel)
        if expected_sha is None:
            raise CollectorError(f"Pristine path {rel!r} is missing from SHA-256 manifest {manifest_path}")
        src = _assert_no_symlink_components(base_dir, rel)
        if src.is_symlink() or not src.is_file():
            raise CollectorError(f"Pristine file missing or non-regular: {src}")
        data = src.read_bytes()
        actual_sha = hashlib.sha256(data).hexdigest()
        if actual_sha != expected_sha:
            raise CollectorError(
                f"Pristine file {rel!r} failed SHA-256 verification against {manifest_path}: "
                f"expected {expected_sha}, got {actual_sha}"
            )
        dst = _assert_no_symlink_components(app_dir, rel)
        dst.parent.mkdir(parents=True, exist_ok=True)
        # Re-check parent & target after mkdir to prevent symlink races.
        dst = _assert_no_symlink_components(app_dir, rel)
        tmp_dst = dst.parent / f".cap-pristine.{os.getpid()}.tmp"
        tmp_dst.write_bytes(data)
        os.replace(tmp_dst, dst)
        restored.append(rel)
    return restored


def _eval_json_path(doc: Any, expr: str) -> Any:
    cleaned = expr.strip()
    if cleaned.startswith("$"):
        cleaned = cleaned[1:]
    if not cleaned:
        return doc
    if not cleaned.startswith(".") and not cleaned.startswith("["):
        cleaned = "." + cleaned
    pos = 0
    cur = doc
    while pos < len(cleaned):
        m = JSON_PATH_TOKEN_RE.match(cleaned, pos)
        if m is None:
            raise CollectorError(f"Unsupported JSON path syntax near {cleaned[pos:]!r} in {expr!r}")
        key_tok, idx_tok = m.group(1), m.group(2)
        if key_tok is not None:
            if not isinstance(cur, dict) or key_tok not in cur:
                raise CollectorError(f"JSON path key {key_tok!r} not found in collector output ({expr!r})")
            cur = cur[key_tok]
        else:
            idx = int(idx_tok)
            if not isinstance(cur, list) or idx >= len(cur):
                raise CollectorError(f"JSON path index [{idx}] out of bounds in collector output ({expr!r})")
            cur = cur[idx]
        pos = m.end()
    return cur


def parse_collector_output(
    parse_spec: Mapping[str, Any],
    *,
    returncode: int,
    stdout: str,
    stderr: str,
) -> float:
    mode = str(parse_spec.get("mode", ""))
    if mode == "exit_code_binary":
        return 1.0 if returncode == 0 else 0.0

    if mode == "regex_count":
        pattern = str(parse_spec["pattern"])
        combined = stdout + ("\n" + stderr if stderr else "")
        return float(len(re.findall(pattern, combined)))

    # JSON modes parse stdout (falling back to last non-empty JSON line if runner emitted prefix logs)
    raw = stdout.strip()
    if not raw:
        raise CollectorError(f"Collector produced empty stdout for parse mode {mode!r}")
    try:
        doc = json.loads(raw)
    except ValueError:
        lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
        try:
            doc = json.loads(lines[-1])
        except (IndexError, ValueError) as exc:
            raise CollectorError(f"Collector stdout is not valid JSON for mode {mode!r}: {exc}") from None

    if mode == "json_path_number":
        val = _eval_json_path(doc, str(parse_spec["value_expr"]))
        fval = _finite_number(val)
        if fval is None:
            raise CollectorError(f"JSON path {parse_spec['value_expr']!r} did not resolve to a finite number: {val!r}")
        return fval

    if mode == "json_path_ratio":
        passed = _finite_number(_eval_json_path(doc, str(parse_spec["passed_expr"])))
        total = _finite_number(_eval_json_path(doc, str(parse_spec["total_expr"])))
        if passed is None or total is None or total <= 0.0:
            raise CollectorError(f"Invalid json_path_ratio operands: passed={passed!r}, total={total!r}")
        ratio = passed / total
        if not math.isfinite(ratio):
            raise CollectorError(f"Non-finite ratio {ratio!r}")
        return ratio

    raise CollectorError(f"Unsupported parse mode {mode!r}")


def _resolve_exec_argv(argv: Sequence[str], *, tests_dir: Path | None) -> list[str]:
    """Resolve interpreter binary & `/tests/...` script paths without altering G3 constraints."""
    resolved = list(argv)
    if resolved[0] == "python3":
        resolved[0] = sys.executable
    if tests_dir is not None and resolved[0] in (sys.executable, "node"):
        base_tests = tests_dir.resolve()
        for idx in range(1, len(resolved)):
            tok = resolved[idx]
            if tok.startswith("-"):
                continue
            if tok.startswith("/tests/") and base_tests != Path("/tests"):
                rel = tok[len("/tests/") :]
                mapped = (base_tests / rel).resolve()
                try:
                    mapped.relative_to(base_tests)
                except ValueError:
                    raise CollectorError(f"Collector script escapes tests_dir: {tok!r}") from None
                if mapped.is_symlink() or not mapped.is_file():
                    raise CollectorError(f"Collector script missing or symlink: {mapped}")
                resolved[idx] = str(mapped)
            break
    return resolved


def merge_metric_outputs(
    base_values: Mapping[str, float],
    base_provenance: Mapping[str, str],
    extra_values: Mapping[str, float],
    extra_provenance: Mapping[str, str],
) -> tuple[dict[str, float], dict[str, str]]:
    """Single-writer merge rule: duplicate metric names fail closed; collectors NEVER overwrite oracle values."""
    merged_vals: dict[str, float] = {}
    merged_prov: dict[str, str] = {}
    for k, v in base_values.items():
        fv = _finite_number(v)
        if fv is None:
            raise CollectorError(f"Non-finite base metric value for {k!r}: {v!r}")
        merged_vals[k] = round(fv, 6)
        if k in base_provenance:
            merged_prov[k] = str(base_provenance[k])

    for k, v in extra_values.items():
        if k in merged_vals or k in merged_prov:
            raise CollectorError(
                f"Fail-closed duplicate metric name {k!r}: collector cannot overwrite an existing or oracle metric"
            )
        fv = _finite_number(v)
        if fv is None:
            raise CollectorError(f"Non-finite collector metric value for {k!r}: {v!r}")
        merged_vals[k] = round(fv, 6)
        if k in extra_provenance:
            merged_prov[k] = str(extra_provenance[k])

    return merged_vals, merged_prov


def run_collectors(
    *,
    specs: Sequence[Mapping[str, Any]],
    app_dir: Path,
    logs_dir: Path,
    hidden_dir: Path | None = None,
    tests_dir: Path | None = None,
    subject_allowed_executables: Sequence[str] = (),
    process_boundary_path: Path | None = None,
) -> tuple[dict[str, float], dict[str, str]]:
    """Validate and execute all declared Tier-2 `parent-process` collectors under `IsolatedGraderSession`."""
    if not specs:
        return {}, {}

    seen_names: set[str] = set()
    for idx, spec in enumerate(specs):
        errs = validate_collector_spec(spec, subject_allowed_executables=subject_allowed_executables)
        if errs:
            raise CollectorError(f"collector[{idx}] refused: {'; '.join(errs)}")
        name = str(spec["name"])
        if name in seen_names:
            raise CollectorError(f"Fail-closed duplicate collector metric name {name!r}")
        seen_names.add(name)

    pb = _load_process_boundary_module(process_boundary_path or (tests_dir / "process_boundary.py" if tests_dir else None))
    values: dict[str, float] = {}
    provenance: dict[str, str] = {}

    with tempfile.TemporaryDirectory(prefix="cap-collectors-priv.") as priv_tmp:
        actual_path = Path(priv_tmp) / "collectors_actual.json"
        with pb.IsolatedGraderSession(
            app_dir=app_dir,
            actual_path=actual_path,
            logs_dir=logs_dir,
            hidden_dir=hidden_dir,
        ) as sess:
            pb.prepare_writable_app_excluding_hidden(app_dir, hidden_dir=hidden_dir)
            base_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C"}

            for spec in specs:
                name = str(spec["name"])
                kind = str(spec.get("kind", "gating"))
                cmd_spec = spec["command"]
                parse_spec = spec["parse"]
                on_err = str(parse_spec.get("on_parse_error", "fail_closed"))
                timeout_sec = int(cmd_spec.get("timeout_sec", DEFAULT_COLLECTOR_TIMEOUT_SEC))
                lo, hi = float(spec.get("range", [0, 1])[0]), float(spec.get("range", [0, 1])[1])

                restore_list = cmd_spec.get("restore_pristine_paths") or []
                if restore_list:
                    restore_pristine_paths(restore_list, app_dir=app_dir)
                    pb.prepare_writable_app_excluding_hidden(app_dir, hidden_dir=hidden_dir)

                exec_argv = _resolve_exec_argv(cmd_spec["argv"], tests_dir=tests_dir)
                proc = sess.spawn(exec_argv, env=base_env)
                timed_out = False
                try:
                    stdout_raw, stderr_raw = proc.communicate(timeout=timeout_sec)
                except subprocess.TimeoutExpired:
                    timed_out = True
                    sess.teardown(proc, terminate_first=False)
                    stdout_raw, stderr_raw = "", ""
                else:
                    sess.teardown(proc)

                if sess.detected_survivors:
                    raise CollectorIntegrityError(
                        f"FAIL-CLOSED: survivor process(es) detected after collector {name!r}: "
                        f"pids={sorted(sess.detected_survivors)}"
                    )

                if timed_out:
                    if kind == "gating" or on_err == "fail_closed":
                        raise CollectorError(f"Collector {name!r} timed out after {timeout_sec}s")
                    continue

                stdout = (stdout_raw or "")[:MAX_COLLECTOR_OUTPUT_BYTES]
                stderr = (stderr_raw or "")[:MAX_COLLECTOR_OUTPUT_BYTES]
                try:
                    val = parse_collector_output(
                        parse_spec,
                        returncode=int(proc.returncode if proc.returncode is not None else 1),
                        stdout=stdout,
                        stderr=stderr,
                    )
                except CollectorError:
                    if kind == "gating" or on_err == "fail_closed":
                        raise
                    continue

                if not math.isfinite(val) or not (lo <= val <= hi):
                    if kind == "gating" or on_err == "fail_closed":
                        raise CollectorError(f"Collector {name!r} value {val!r} outside declared range [{lo}, {hi}]")
                    continue

                values[name] = round(val, 6)
                provenance[name] = "parent-process"

            # Final untainted & zero-survivor verification through IsolatedGraderSession
            try:
                sess.write_actuals({"values": values, "provenance": provenance})
            except RuntimeError as exc:
                raise CollectorIntegrityError(str(exc)) from None

    return values, provenance


def write_metric_files_atomic(
    *,
    logs_dir: Path,
    values: Mapping[str, float],
    provenance: Mapping[str, str],
) -> None:
    """Single atomic writer for `metric-values.json` and `metric-provenance.json`."""
    if not values:
        return
    logs_dir.mkdir(parents=True, exist_ok=True)
    for fname, payload in (("metric-values.json", dict(values)), ("metric-provenance.json", dict(provenance))):
        dst = logs_dir / fname
        if dst.is_symlink():
            raise CollectorError(f"Refused symlink output path: {dst}")
        tmp = logs_dir / f".{fname}.{os.getpid()}.tmp"
        tmp.write_text(json.dumps(payload, sort_keys=True), encoding="utf-8")
        os.replace(tmp, dst)
