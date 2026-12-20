"""Mechanical quality checks after the trial (the eval Jobs' quality task), on what the from-pr verifier saves in
<trial>/verifier/quality/ (changed.txt, and the base and agent versions of each changed file). One row per trial in cap_evals.harbor_quality
(infra/terraform/workspace/eval_results.tf). Report only: no score or gate reads it.

- Scope against the task's reference change, the files solution/solve.sh's patch touches: extra files (changed outside the reference),
  missed files, new files (added outside the reference), dependency manifests changed outside the reference, and lines added and removed.
  Test files are left out: test modules, the hidden test files and the files beside them.
- New findings, the agent's version of each changed non-test file against its base version: ruff (lint, default rules, no project config), Bandit
  (security; medium and high severity counted apart too) and detect-secrets (secrets; always --no-verify, because by default it sends each
  secret it finds to the vendor's API to check it). A finding counts as new when the agent's version has more of it than the base version,
  by file, rule and message (line numbers move).

Run as a script, it scores runs in the volume (--run-ids, or all of them) and appends rows for trials not yet scored with these tool
versions; without --table it prints the rows.
"""

import argparse
import difflib
import fnmatch
import importlib.util
import json
import re
import subprocess
import sys
from collections import Counter
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path, PurePosixPath

TOOLS = ("ruff", "bandit", "detect-secrets")
DEPENDENCY_FILES = ("requirements*.txt", "requirements*.in", "constraints*.txt", "pyproject.toml", "setup.py", "setup.cfg", "Pipfile",
                    "Pipfile.lock", "poetry.lock", "uv.lock", "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
                    "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "Gemfile", "Gemfile.lock", "pom.xml", "build.gradle",
                    "build.gradle.kts", "environment.yml", "conda.yml")
CAP = 50


def tools_version() -> str:
    return ", ".join(f"{t} {version(t)}" for t in TOOLS)


def reference(solve_sh: Path) -> dict[str, tuple[int, int]] | None:
    """{path: (lines added, lines removed)} of the patch in solution/solve.sh, or None without one."""
    if not solve_sh.is_file():
        return None
    files, current = {}, None
    for line in solve_sh.read_text(errors="replace").splitlines():
        if m := re.match(r"diff --git a/(\S+) b/(\S+)", line):
            current = m.group(2)
            files[current] = [0, 0]
        elif current and line.startswith("+") and not line.startswith("+++"):
            files[current][0] += 1
        elif current and line.startswith("-") and not line.startswith("---"):
            files[current][1] += 1
    return {f: (a, r) for f, (a, r) in files.items()} or None


def is_test(path: str, hidden: set[str]) -> bool:
    """A test module, a hidden test file, or a file in a directory of one (the verifier's own rule)."""
    p = PurePosixPath(path)
    if path in hidden or fnmatch.fnmatch(p.name, "test_*.py") or fnmatch.fnmatch(p.name, "*_test.py"):
        return True
    dirs = {str(PurePosixPath(h).parent) for h in hidden} - {"."}
    return any(path.startswith(d + "/") for d in dirs)


# verify.sh exports a changed file only if it is at most 1048576 bytes (every task template, `stat -c %s … -le 1048576`), so at this
# cap no exported file changes its counts: harbor_quality is history that later runs are compared against. It bounds the bytes read.
MAX_FILE_BYTES = 1_048_576


def inside_export(path: str) -> bool:
    """False for a path changed.txt lists that is absolute or leaves the export folder with '..': the agent wrote changed.txt's
    paths, so such a path is refused rather than read."""
    p = PurePosixPath(path)
    return not p.is_absolute() and ".." not in p.parts


def _lines(path: Path) -> list[str] | None:
    """The file's lines: [] when it is missing; None when it is larger than MAX_FILE_BYTES (at most that many bytes plus one are read)
    or not UTF-8."""
    if not path.is_file():
        return []
    with path.open("rb") as f:
        raw = f.read(MAX_FILE_BYTES + 1)
    if len(raw) > MAX_FILE_BYTES:
        return None
    try:
        return raw.decode("utf-8").splitlines()
    except UnicodeDecodeError:
        return None


def _run(args: list[str], cwd: Path) -> str:
    result = subprocess.run([sys.executable, "-m", *args], cwd=cwd, capture_output=True, text=True)
    # Ruff uses --exit-zero. Only Bandit signals findings with exit 1. Never
    # put scanner output, which can contain submitted source, in an exception.
    if result.returncode == 0 and result.stdout.strip():
        return result.stdout
    if args[0] == "bandit" and result.returncode == 1:
        report = _scanner_json(result.stdout, "bandit")
        if isinstance(report, dict) and isinstance(report.get("results"), list) and report["results"]:
            return result.stdout
    name = "secret scanner" if args[0] == "detect_secrets" else args[0]
    raise RuntimeError(f"{name} unavailable: exit {result.returncode} or missing output")


def _scanner_json(raw: str, name: str):
    try:
        return json.loads(raw)
    except ValueError:
        raise RuntimeError(f"{name} unavailable: invalid scanner output") from None


def detect_secrets_findings(root: Path, *, require_installed: bool = False) -> list[dict]:
    """Run detect-secrets --no-verify under root (always --no-verify so secrets are never sent to vendor APIs).

    A failed scanner process always raises. With `require_installed=True` the task gate and quality reports
    also require the module and a valid report, even if there are no findings."""
    if not root.is_dir() or not any(root.rglob("*")):
        return []
    if importlib.util.find_spec("detect_secrets") is None:
        if require_installed:
            raise RuntimeError("secret scanner unavailable: detect-secrets is not installed")
        return []
    args = ["detect_secrets", "scan", "--all-files", "--no-verify", "."]
    raw = _run(args, root)
    if require_installed and not raw.strip():
        raise RuntimeError("secret scanner unavailable: detect-secrets produced no output")
    try:
        secrets = json.loads(raw or "{}")
    except ValueError:
        if require_installed:
            raise RuntimeError("secret scanner unavailable: invalid detect-secrets output") from None
        return []
    if not isinstance(secrets, dict) or not isinstance(secrets.get("results"), dict):
        if require_installed:
            raise RuntimeError("secret scanner unavailable: unexpected detect-secrets output")
        return []
    out = []
    for file, found in (secrets.get("results") or {}).items():
        for f in found:
            # The hash identifies the secret without storing it.
            out.append({"tool": "detect-secrets", "rule": f["type"], "file": file, "line": f.get("line_number"),
                        "message": f.get("hashed_secret", ""), "severity": None})
    return out


def findings(root: Path) -> list[dict]:
    """ruff, Bandit and detect-secrets findings under root: tool, rule, file, line, message, severity."""
    if not root.is_dir() or not any(root.rglob("*")):
        return []
    out = []
    ruff_args = ["ruff", "check", "--isolated", "--no-cache", "--exit-zero", "--output-format", "json", "."]
    ruff = _scanner_json(_run(ruff_args, root), "ruff")
    if not isinstance(ruff, list):
        raise RuntimeError("ruff unavailable: unexpected scanner output")
    for f in ruff:
        out.append({"tool": "ruff", "rule": f.get("code") or "syntax", "file": str(Path(f["filename"]).resolve().relative_to(root.resolve())),
                    "line": (f.get("location") or {}).get("row"), "message": f.get("message", ""), "severity": None})
    bandit = _scanner_json(_run(["bandit", "-r", ".", "-f", "json", "-q"], root), "bandit")
    if not isinstance(bandit, dict) or not isinstance(bandit.get("results"), list):
        raise RuntimeError("bandit unavailable: unexpected scanner output")
    if bandit.get("errors"):
        # Invalid submitted Python can be unparseable. Keep the available findings
        # and disclose limited coverage without logging the source or diagnostics.
        print("Bandit reported file errors. Findings cover only the files it could inspect.")
    for f in bandit["results"]:
        out.append({"tool": "bandit", "rule": f["test_id"], "file": str(PurePosixPath(f["filename"]).relative_to(".")), "line": f.get("line_number"),
                    "message": f.get("issue_text", ""), "severity": f.get("issue_severity")})
    out.extend(detect_secrets_findings(root, require_installed=True))
    return out


def new_findings(base: list[dict], agent: list[dict]) -> list[dict]:
    key = lambda f: (f["tool"], f["file"], f["rule"], f["message"])  # noqa: E731
    extra = Counter(map(key, agent)) - Counter(map(key, base))
    new = []
    for f in agent:
        if extra[key(f)] > 0:
            extra[key(f)] -= 1
            new.append(f)
    return new


def score(export: Path, task_dir: Path | None) -> dict:
    """The quality columns of one trial's row from its export and its task."""
    changed = [line.split(" ", 1) for line in (export / "changed.txt").read_text().splitlines() if " " in line]
    changed = [(s, p) for s, p in changed if inside_export(p)]
    hidden = {str(p.relative_to(task_dir / "tests" / "hidden")) for p in (task_dir / "tests" / "hidden").rglob("*") if p.is_file()} \
        if task_dir and (task_dir / "tests" / "hidden").is_dir() else set()
    ref = reference(task_dir / "solution" / "solve.sh") if task_dir else None
    code = [(s, p) for s, p in changed if not is_test(p, hidden)]
    ref_files = set(ref or {})
    added = removed = 0
    for status, path in code:
        old, new = _lines(export / "base" / path), _lines(export / "agent" / path)
        if old is None or new is None:
            continue
        for line in difflib.unified_diff(old, new, lineterm="", n=0):
            if line.startswith("+") and not line.startswith("+++"):
                added += 1
            elif line.startswith("-") and not line.startswith("---"):
                removed += 1
    # Test files are left out here too: an agent that adds tests would otherwise add Bandit's assert warnings, for example.
    new = [f for f in new_findings(findings(export / "base"), findings(export / "agent")) if not is_test(f["file"], hidden)]
    extra = sorted(p for _, p in code if p not in ref_files) if ref is not None else []
    details = {
        "extra_files": extra[:CAP],
        "missed_files": sorted(ref_files - {p for _, p in changed})[:CAP] if ref is not None else [],
        "new_files": sorted(p for s, p in code if s == "A" and p not in ref_files)[:CAP],
        "dependency_changes": sorted(p for _, p in changed if p not in ref_files
                                     and any(fnmatch.fnmatch(PurePosixPath(p).name, g) for g in DEPENDENCY_FILES))[:CAP],
        "new_findings": {t: [f for f in new if f["tool"] == t][:CAP] for t in TOOLS},
    }
    count = lambda tool, sev=None: sum(f["tool"] == tool and (sev is None or f["severity"] in sev) for f in new)  # noqa: E731
    return {
        "has_reference": ref is not None,
        "files_changed": len(code),
        "extra_files": len(extra) if ref is not None else None,
        "missed_files": len(ref_files - {p for _, p in changed}) if ref is not None else None,
        "new_files": sum(s == "A" and p not in ref_files for s, p in code),
        "dependency_changes": len(details["dependency_changes"]),
        "lines_added": added,
        "lines_removed": removed,
        "reference_lines_added": sum(a for a, _ in ref.values()) if ref else None,
        "reference_lines_removed": sum(r for _, r in ref.values()) if ref else None,
        "lint_new": count("ruff"),
        "security_new": count("bandit"),
        "security_new_high": count("bandit", {"MEDIUM", "HIGH"}),
        "secrets_new": count("detect-secrets"),
        "details": json.dumps(details),
    }


def trial_rows(run_dir: Path, run_id: str, code_dir: Path) -> list[dict]:
    from cap_harbor.results import read_trial_files

    scored_at, tools = datetime.now(timezone.utc), tools_version()

    def scan(result: Path) -> dict | None:
        export = result.parent / "verifier" / "quality"
        if not (export / "changed.txt").is_file():
            return None
        r = json.loads(result.read_text())
        task = (r["config"]["task"] or {}).get("path")
        task_dir = (code_dir / task if not Path(task).is_absolute() else Path(task)) if task else None
        return {
            "run_id": run_id, "trial_id": str(r["id"]), "trial_name": r["trial_name"], "task_name": r["task_name"],
            "harness": r["agent_info"]["name"], "scored_at": scored_at, "tools": tools,
            **score(export, task_dir if task_dir and task_dir.is_dir() else None),
        }

    # Same layout as results.py: <run>/<job>/<trial>/result.json, plus <run>/excluded/<trial>/.
    paths = sorted(run_dir.glob("*/*/result.json"))
    return [row for row in read_trial_files(paths, scan) if row is not None]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-ids", default="", help="Space-separated job-<id> run directories; empty scores every run in the volume")
    p.add_argument("--volume", required=True)
    p.add_argument("--code-dir", required=True, help="evals/harbor: the tasks' reference changes, and the cap_harbor package")
    p.add_argument("--table", help="cap_evals.harbor_quality; without it the rows are printed")
    a = p.parse_args()
    sys.path.insert(0, a.code_dir)
    from cap_harbor.arms import expand
    from cap_harbor.results import append

    spark = None
    if a.table:
        from pyspark.sql import SparkSession
        spark = SparkSession.builder.getOrCreate()
    # A run with arms (cap_harbor/arms.py) is scanned with all of its arms; with none listed, every run folder is.
    run_ids = expand(Path(a.volume), a.run_ids.split()) or sorted(d.name for d in Path(a.volume).iterdir()
                                                                  if d.is_dir() and d.name.startswith("job-"))
    for run_id in run_ids:
        rows = trial_rows(Path(a.volume) / run_id, run_id, Path(a.code_dir))
        print(run_id, f"{len(rows)} trials with a quality export")
        for r in rows:
            print("  ", r["trial_name"], {k: v for k, v in r.items() if k not in ("details", "run_id", "trial_id", "trial_name", "task_name",
                                                                                 "scored_at", "tools")})
        if spark is not None:
            print(run_id, f"recorded {append(spark, a.table, rows, same=('tools',))} of {len(rows)} trials")


if __name__ == "__main__":
    main()
