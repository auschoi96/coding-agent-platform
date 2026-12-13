"""Value Study Studio Phase 2 (P2-1) merged-PR importer (`cap-pr-import`).

Wraps `evals/harbor/task-template/from-pr/` to convert a staged merged-PR bundle into a
deterministic Harbor task:
- Strips ALL post-`base_sha` git history (`git archive <base_sha>` -> single-commit orphan repo)
  so no post-base commits or solution leaks exist inside the task snapshot.
- Scans BOTH the PR bundle AND every non-`.git` file in the `base_sha` snapshot against
  secret filenames, secret/PII patterns, and the runtime G6 denylist
  (`/Volumes/<catalog>/cap_evals/study_config/scrub_denylist.txt`); fails closed if the
  Phase 0 Volume root does not exist (returns `[]` only when the optional denylist file itself
  is absent inside an existing Volume).
- Materializes hidden test files under `tests/hidden/<repo-rel-path>`, writes `solution/solution.patch`
  separately (zero heredoc), quotes `CAP_TESTS` with `shlex.quote` after strict path validation,
  records `tests/expected_tests.json` from the oracle run, and sets `0755` on executable scripts.
- Evaluates deterministic 2-point / 3-point proof verdicts (`oracle >= 1.0`, `nop <= 0.0`,
  optional `weak < 1.0`, `integrity_clean == True`, rejecting `NaN`/`Inf`/`bool`/out-of-range).
"""

from __future__ import annotations

import io
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

MAX_DENYLIST_BYTES = 64 * 1024
MAX_DENYLIST_TERMS = 500
MAX_SNAPSHOT_SCAN_FILE_BYTES = 2 * 1024 * 1024
REQUIRED_GRADER_FILES: tuple[str, ...] = ("verify.sh", "run_tests.py", "process_boundary.py")
FULL_SHA_RE = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)
SAFE_SLUG_RE = re.compile(r"[^a-z0-9_-]+")
SAFE_TEST_TARGET_RE = re.compile(r"^[A-Za-z0-9_./-]{1,256}$")
SAFE_IMPORT_ROOT_RE = re.compile(r"^[A-Za-z0-9_./-]{1,128}$")
SHELL_META_TOKENS: tuple[str, ...] = ("$(", "`", ";", "|", "&", ">", "<", "\n", "\r", "\x00", "$", "{", "}", "\\")
SECRET_FILENAME_RE = re.compile(
    r"(?:^|/)(?:\.env(?:\.[^/]+)?|\.databrickscfg|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|"
    r"credentials(?:\.json)?|secrets?\.(?:ya?ml|json|toml)|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$",
    re.IGNORECASE,
)

CORPORATE_EMAIL_RE = re.compile(
    r"\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net|invalid)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"
)
INTERNAL_HOST_RE = re.compile(r"\b[a-z0-9-]+\.(?:corp|internal)\b", re.IGNORECASE)
SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bdapi[A-Za-z0-9_-]{8,}\b"), "Databricks token pattern"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"), "API key pattern"),
    (re.compile(r"\bAKIA[0-9A-Z]{12,}\b"), "AWS access key pattern"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9_]{8,}\b"), "GitHub token pattern"),
    (re.compile(r"\bxox[a-z]-[A-Za-z0-9-]{8,}\b"), "Slack token pattern"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"), "JWT token pattern"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "PEM private key block"),
)


class PrImportError(Exception):
    """Base error for PR import validation and packaging."""


class VolumeMissingError(PrImportError):
    """Raised fail-closed when the Phase 0 `study_config` Volume mount is absent."""


class G6BlockedError(PrImportError):
    """Raised when G6 runtime denylist, PII, or secret scanning blocks a PR bundle or snapshot."""


@dataclass(frozen=True)
class PrMeta:
    repo: str
    pr_number: int
    base_sha: str
    head_sha: str
    title: str
    test_command: str
    test_targets: tuple[str, ...]
    language: str = "python"
    test_runner: str = "pytest"
    import_roots: str = "."
    expected_tests: tuple[str, ...] | None = None


@dataclass(frozen=True)
class PrImportTaskResult:
    task_slug: str
    output_dir: Path
    base_sha: str
    stripped_head_sha: str | None


@dataclass(frozen=True)
class ProofVerdict:
    passed: bool
    reasons: tuple[str, ...]


def load_g6_denylist(denylist_path: Path, *, volume_root: Path | None = None) -> list[str]:
    """Load runtime G6 denylist terms from Phase 0 `study_config` Volume.

    Fails closed (`VolumeMissingError`) if `volume_root` is missing; returns `[]` ONLY when
    `volume_root` exists and the optional `scrub_denylist.txt` file has not been created yet.
    Checks symlink/regular-file/size BEFORE reading bytes.
    """
    parent_root = volume_root if volume_root is not None else denylist_path.parent
    if not parent_root.exists() or not parent_root.is_dir():
        raise VolumeMissingError(
            f"Phase 0 study_config volume root does not exist: {parent_root}. "
            "Deploy Phase 0 (bundles/core + infra/terraform/workspace) before importing PR tasks."
        )
    if denylist_path.is_symlink():
        raise PrImportError(f"Refused symlink denylist file: {denylist_path}")
    if not denylist_path.exists():
        return []
    if not denylist_path.is_file():
        raise PrImportError(f"G6 denylist path is not a regular file: {denylist_path}")
    size = denylist_path.stat().st_size
    if size > MAX_DENYLIST_BYTES:
        raise PrImportError(f"G6 denylist exceeds {MAX_DENYLIST_BYTES} byte limit ({size} bytes).")
    raw = denylist_path.read_bytes()
    if len(raw) > MAX_DENYLIST_BYTES:
        raise PrImportError(f"G6 denylist exceeds {MAX_DENYLIST_BYTES} byte limit.")
    seen: set[str] = set()
    terms: list[str] = []
    for line in raw.decode("utf-8").splitlines():
        cleaned = line.strip()
        if not cleaned or cleaned.startswith("#"):
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        terms.append(cleaned)
        if len(terms) >= MAX_DENYLIST_TERMS:
            break
    return terms


def scan_text_for_g6_and_pii(text: str, denylist: Sequence[str] = ()) -> list[str]:
    """Return finding labels (never echoing raw secrets or denylist terms)."""
    findings: list[str] = []
    for term in denylist:
        cleaned = term.strip()
        if len(cleaned) < 2:
            continue
        pat = re.compile(rf"(?<![A-Za-z0-9]){re.escape(cleaned)}(?![A-Za-z0-9])", re.IGNORECASE)
        if pat.search(text):
            findings.append(f"G6 denylist term ({len(cleaned)} chars)")
    if CORPORATE_EMAIL_RE.search(text):
        findings.append("non-example corporate email address")
    for pat, label in SECRET_PATTERNS:
        if pat.search(text):
            findings.append(label)
    if INTERNAL_HOST_RE.search(text):
        findings.append("internal corporate hostname (.corp/.internal)")
    return findings


def _scan_directory_for_g6_and_secrets(root_dir: Path, denylist: Sequence[str], *, label: str) -> None:
    """Scan every non-`.git` file under `root_dir` for secret filenames, secrets, PII, and G6 terms."""
    for path in sorted(root_dir.rglob("*")):
        rel_parts = path.relative_to(root_dir).parts
        if ".git" in rel_parts:
            continue
        if path.is_symlink():
            raise PrImportError(f"Refused symlink in {label}: {'/'.join(rel_parts)}")
        if not path.is_file():
            continue
        rel = path.relative_to(root_dir).as_posix()
        if SECRET_FILENAME_RE.search(rel):
            raise G6BlockedError(f"Refused secret-bearing filename in {label}: {rel}")
        size = path.stat().st_size
        if size > MAX_SNAPSHOT_SCAN_FILE_BYTES:
            continue
        raw = path.read_bytes()
        text = raw.decode("utf-8", errors="ignore")
        findings = scan_text_for_g6_and_pii(text, denylist)
        if findings:
            raise G6BlockedError(f"{label} file {rel} blocked by G6/PII scan: {', '.join(sorted(set(findings)))}")


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def strip_post_base_git_history(
    repo_dir: Path,
    base_sha: str,
    dest_dir: Path,
    *,
    denylist: Sequence[str] = (),
) -> str:
    """Export exact tree at `base_sha` into `dest_dir` with a fresh 1-commit history.

    Guarantees ZERO post-`base_sha` commits, refs, or files exist in `dest_dir`, and scans
    every non-`.git` file in the snapshot for secret filenames, secrets, PII, and G6 terms
    (cleaning up `dest_dir` on any refusal).
    """
    if not FULL_SHA_RE.match(base_sha):
        raise PrImportError(f"base_sha must be a 40-char git SHA, got {base_sha!r}")
    if dest_dir.exists():
        shutil.rmtree(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)

    try:
        archive = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "archive", "--format=tar", base_sha],
            cwd=repo_dir,
            check=True,
            capture_output=True,
        )
        with tarfile.open(fileobj=io.BytesIO(archive.stdout), mode="r:") as tf:
            for member in tf.getmembers():
                if member.issym() or member.islnk():
                    raise PrImportError(f"Refused symlink in base snapshot archive: {member.name}")
                if member.name.startswith("/") or ".." in Path(member.name).parts:
                    raise PrImportError(f"Refused unsafe path in base snapshot archive: {member.name}")
            tf.extractall(dest_dir, filter="data")

        _scan_directory_for_g6_and_secrets(dest_dir, denylist, label="base snapshot")

        _git(dest_dir, "init", "-q")
        _git(dest_dir, "add", "-A")
        _git(
            dest_dir,
            "-c",
            "user.name=base",
            "-c",
            "user.email=base@example.invalid",
            "commit",
            "-qm",
            "base",
        )
        count = int(_git(dest_dir, "rev-list", "--count", "HEAD"))
        if count != 1:
            raise PrImportError(f"Expected single stripped base commit, found {count}")
        return _git(dest_dir, "rev-parse", "HEAD")
    except BaseException:
        shutil.rmtree(dest_dir, ignore_errors=True)
        raise


def _validate_test_target(target: str) -> str:
    cleaned = target.strip()
    if not cleaned or cleaned.startswith("-") or cleaned.startswith("/"):
        raise PrImportError(f"Invalid test target (must be plain relative path): {target!r}")
    if any(tok in cleaned for tok in SHELL_META_TOKENS):
        raise PrImportError(f"Refused shell metacharacter in test target: {target!r}")
    if not SAFE_TEST_TARGET_RE.fullmatch(cleaned):
        raise PrImportError(f"Invalid characters in test target: {target!r}")
    parts = cleaned.split("/")
    if any(p in ("", ".", "..") or p.lower() == ".git" for p in parts):
        raise PrImportError(f"Refused traversal or empty segment in test target: {target!r}")
    return cleaned


def _extract_safe_test_targets(test_command: str, raw_targets: object) -> tuple[str, ...]:
    if raw_targets is not None:
        if not isinstance(raw_targets, list) or not raw_targets or not all(isinstance(t, str) for t in raw_targets):
            raise PrImportError("pr_meta.json test_targets must be a non-empty list of relative path strings")
        return tuple(_validate_test_target(t) for t in raw_targets)

    if any(tok in test_command for tok in SHELL_META_TOKENS):
        raise PrImportError("Refused shell metacharacter in test_command")
    try:
        tokens = shlex.split(test_command)
    except ValueError as exc:
        raise PrImportError(f"Malformed test_command: {exc}") from None
    if not tokens:
        raise PrImportError("pr_meta.json test_command must name at least one test target path")

    idx = 0
    if tokens[0] in ("pytest", "unittest"):
        idx = 1
    elif len(tokens) >= 3 and tokens[0] in ("python", "python3") and tokens[1] == "-m" and tokens[2] in ("pytest", "unittest"):
        idx = 3

    # Allow only closed zero-argument verbosity flags right after the runner token.
    while idx < len(tokens) and tokens[idx] in ("-q", "-v", "-vv"):
        idx += 1

    target_tokens = tokens[idx:]
    if not target_tokens:
        raise PrImportError("test_command contains no test target paths")
    return tuple(_validate_test_target(t) for t in target_tokens)


def _parse_pr_meta(raw_text: str) -> PrMeta:
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise PrImportError(f"pr_meta.json is not valid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise PrImportError("pr_meta.json must be a JSON object")
    repo = str(data.get("repo", "")).strip()
    pr_number = data.get("pr_number")
    base_sha = str(data.get("base_sha", "")).strip().lower()
    head_sha = str(data.get("head_sha", "")).strip().lower()
    title = str(data.get("title", "")).strip()
    test_command = str(data.get("test_command", "")).strip()
    if not repo or isinstance(pr_number, bool) or not isinstance(pr_number, int) or pr_number < 1:
        raise PrImportError("pr_meta.json requires non-empty repo and positive integer pr_number (not bool)")
    if not FULL_SHA_RE.match(base_sha) or not FULL_SHA_RE.match(head_sha) or base_sha == head_sha:
        raise PrImportError("pr_meta.json requires distinct 40-char base_sha and head_sha")
    if not title or not test_command:
        raise PrImportError("pr_meta.json requires non-empty title and test_command")

    language = str(data.get("language", "python")).strip()
    if language not in ("python", "javascript", "typescript"):
        raise PrImportError(f"Unsupported pr_meta.json language: {language!r}")
    test_runner = str(data.get("test_runner", "pytest")).strip()
    if test_runner not in ("pytest", "unittest"):
        raise PrImportError(f"Unsupported pr_meta.json test_runner: {test_runner!r}")
    import_roots = str(data.get("import_roots", ".")).strip()
    if not import_roots or any(tok in import_roots for tok in SHELL_META_TOKENS):
        raise PrImportError(f"Invalid pr_meta.json import_roots: {import_roots!r}")
    for root_seg in import_roots.split(":"):
        if root_seg != "." and (
            not SAFE_IMPORT_ROOT_RE.fullmatch(root_seg)
            or root_seg.startswith("/")
            or root_seg.startswith("-")
            or ".." in root_seg.split("/")
        ):
            raise PrImportError(f"Invalid import root path: {root_seg!r}")

    test_targets = _extract_safe_test_targets(test_command, data.get("test_targets"))

    expected_raw = data.get("expected_tests")
    expected_tests: tuple[str, ...] | None = None
    if expected_raw is not None:
        if not isinstance(expected_raw, list) or not expected_raw or not all(isinstance(t, str) and t.strip() for t in expected_raw):
            raise PrImportError("pr_meta.json expected_tests must be a non-empty list of test ID strings")
        expected_tests = tuple(t.strip() for t in expected_raw)

    return PrMeta(
        repo=repo,
        pr_number=pr_number,
        base_sha=base_sha,
        head_sha=head_sha,
        title=title,
        test_command=test_command,
        test_targets=test_targets,
        language=language,
        test_runner=test_runner,
        import_roots=import_roots,
        expected_tests=expected_tests,
    )


def _extract_patch_paths(patch_text: str) -> list[str]:
    """Extract and validate repo-relative target paths touched by a unified diff."""
    paths: list[str] = []
    seen: set[str] = set()
    for line in patch_text.splitlines():
        if line.startswith("+++ "):
            raw = line[4:].split("\t", 1)[0].strip()
            if raw == "/dev/null":
                continue
            rel = raw[2:] if raw.startswith("b/") else raw
            safe_rel = _validate_test_target(rel)
            if SECRET_FILENAME_RE.search(safe_rel):
                raise G6BlockedError(f"Refused secret-bearing filename in tests.patch: {safe_rel}")
            if safe_rel not in seen:
                seen.add(safe_rel)
                paths.append(safe_rel)
    if not paths:
        raise PrImportError("tests.patch does not define any target test files (missing +++ b/<path> headers)")
    return paths


def _materialize_hidden_tests(
    *,
    tests_patch: str,
    hidden_dir: Path,
    snapshot_dir: Path | None,
) -> list[str]:
    """Apply `tests.patch` onto a clean base tree and materialize touched files under `tests/hidden/<rel>`."""
    rel_paths = _extract_patch_paths(tests_patch)
    with tempfile.TemporaryDirectory(prefix="cap-pr-tests-") as tmp:
        work = Path(tmp) / "work"
        if snapshot_dir is not None and snapshot_dir.is_dir():
            shutil.copytree(snapshot_dir, work)
        else:
            work.mkdir(parents=True)
            _git(work, "init", "-q")
        patch_file = Path(tmp) / "tests.patch"
        patch_file.write_text(tests_patch, encoding="utf-8")
        proc = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "apply", "--whitespace=nowarn", str(patch_file)],
            cwd=work,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise PrImportError(f"Failed to materialize tests.patch: {(proc.stderr or proc.stdout).strip()}")
        for rel in rel_paths:
            src = work / rel
            if src.is_symlink() or not src.is_file():
                raise PrImportError(f"Expected materialized hidden test file missing or invalid: {rel}")
            dst = hidden_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
    return rel_paths


def _record_oracle_expected_tests(
    *,
    snapshot_dir: Path,
    solution_patch: Path,
    hidden_dir: Path,
    run_tests_py: Path,
    meta: PrMeta,
) -> list[str]:
    """Run the oracle (`solution.patch` + materialized hidden tests) via `run_tests.py` to record expected test IDs."""
    with tempfile.TemporaryDirectory(prefix="cap-pr-oracle-") as tmp:
        tmp_path = Path(tmp)
        app_dir = tmp_path / "app"
        shutil.copytree(snapshot_dir, app_dir)
        apply_proc = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "apply", "--whitespace=nowarn", str(solution_patch)],
            cwd=app_dir,
            capture_output=True,
            text=True,
        )
        if apply_proc.returncode != 0:
            raise PrImportError(
                f"Oracle solution.patch failed to apply cleanly to base_sha: {(apply_proc.stderr or apply_proc.stdout).strip()}"
            )
        shutil.copytree(hidden_dir, app_dir, dirs_exist_ok=True)
        results_json = tmp_path / "oracle-results.json"
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "CAP_IMPORT_ROOTS": meta.import_roots,
        }
        proc = subprocess.run(
            [sys.executable, "-I", str(run_tests_py), meta.test_runner, str(app_dir), str(results_json), *meta.test_targets],
            env=env,
            capture_output=True,
            text=True,
        )
        if not results_json.is_file():
            raise PrImportError(
                f"Oracle run produced no test-results.json (rc={proc.returncode}): {(proc.stderr or proc.stdout).strip()}"
            )
        results = json.loads(results_json.read_text(encoding="utf-8"))
        if results.get("foreign"):
            raise PrImportError(f"Oracle run detected foreign shadowed modules: {results['foreign']}")
        outcomes = results.get("outcomes") or {}
        failed = sorted(t for t, o in outcomes.items() if o in ("failed", "error"))
        if failed:
            raise PrImportError(f"Oracle run had failing tests: {', '.join(failed[:10])}")
        passed = sorted(t for t, o in outcomes.items() if o == "passed")
        if not passed:
            raise PrImportError("Oracle run recorded 0 passing tests; cannot write expected_tests.json")
        return passed


def _default_from_pr_template_dir() -> Path:
    here = (
        Path(__file__).resolve()
        if "__file__" in globals()
        else Path.cwd() / "evals" / "harbor" / "cap_harbor" / "pr_import.py"
    )
    return here.parent.parent / "task-template" / "from-pr"


def _resolve_template_dir(template_dir: Path | None) -> Path:
    tpl = template_dir if template_dir is not None else _default_from_pr_template_dir()
    if not tpl.is_dir():
        raise PrImportError(
            f"from-pr template directory not found at {tpl}; pass an explicit template_dir "
            f"containing tests/{{{', '.join(REQUIRED_GRADER_FILES)}}}."
        )
    missing = [name for name in REQUIRED_GRADER_FILES if not (tpl / "tests" / name).is_file()]
    if missing:
        raise PrImportError(
            f"template_dir {tpl} is missing required grader file(s) under tests/: {', '.join(missing)}"
        )
    return tpl


def _slugify(repo: str, pr_number: int) -> str:
    clean = SAFE_SLUG_RE.sub("-", repo.lower()).strip("-") or "repo"
    return f"{clean[:48]}-pr{pr_number}"


def build_from_pr_task(
    bundle_dir: Path,
    output_dir: Path,
    *,
    template_dir: Path | None = None,
    denylist: Sequence[str] = (),
    repo_snapshot_dir: Path | None = None,
    expected_tests: Sequence[str] | None = None,
) -> PrImportTaskResult:
    """Validate a staged PR bundle and emit a Harbor task wrapping `task-template/from-pr/`."""
    tpl = _resolve_template_dir(template_dir)

    for path in sorted(bundle_dir.rglob("*")):
        if path.is_symlink():
            raise PrImportError(f"Refused symlink in PR bundle: {path.name}")
        if path.is_file():
            rel = path.relative_to(bundle_dir).as_posix()
            if SECRET_FILENAME_RE.search(rel):
                raise G6BlockedError(f"Refused secret-bearing filename in PR bundle: {rel}")
            raw = path.read_bytes()
            if b"\x00" in raw:
                raise PrImportError(f"Refused binary file in PR bundle: {rel}")
            findings = scan_text_for_g6_and_pii(raw.decode("utf-8"), denylist)
            if findings:
                raise G6BlockedError(f"PR bundle file {rel} blocked by G6/PII scan: {', '.join(sorted(set(findings)))}")

    meta_path = bundle_dir / "pr_meta.json"
    sol_path = bundle_dir / "solution.patch"
    tests_path = bundle_dir / "tests.patch"
    for req in (meta_path, sol_path, tests_path):
        if not req.is_file():
            raise PrImportError(f"PR bundle missing required file: {req.name}")

    meta = _parse_pr_meta(meta_path.read_text(encoding="utf-8"))
    sol_patch = sol_path.read_text(encoding="utf-8")
    tests_patch = tests_path.read_text(encoding="utf-8")

    task_slug = _slugify(meta.repo, meta.pr_number)
    if output_dir.exists():
        shutil.rmtree(output_dir)

    try:
        (output_dir / "environment").mkdir(parents=True)
        (output_dir / "solution").mkdir(parents=True)
        (output_dir / "tests" / "hidden").mkdir(parents=True)

        # Copy immutable template grader files directly from task-template/from-pr/tests/
        for grader_file in REQUIRED_GRADER_FILES:
            src = tpl / "tests" / grader_file
            dst = output_dir / "tests" / grader_file
            shutil.copy2(src, dst)
        os.chmod(output_dir / "tests" / "verify.sh", 0o755)

        stripped_head: str | None = None
        snapshot_dir: Path | None = None
        if repo_snapshot_dir is not None:
            snapshot_dir = output_dir / "environment" / "snapshot"
            stripped_head = strip_post_base_git_history(
                repo_snapshot_dir,
                meta.base_sha,
                snapshot_dir,
                denylist=denylist,
            )

        dockerfile_lines = [
            "FROM ubuntu:24.04",
            "RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git python3 python3-pytest \\",
            " && rm -rf /var/lib/apt/lists/*",
            "WORKDIR /app",
        ]
        if stripped_head is not None:
            dockerfile_lines.extend(
                [
                    "COPY snapshot/ /app/",
                    "RUN find . -path ./.git -prune -o -name __pycache__ -prune -o \\( -type f -o -type l \\) -print0 | sort -z | xargs -0 -r sha256sum > /opt/cap-base.sha256 \\",
                    " && cp -a /app /opt/cap-base && rm -rf /opt/cap-base/.git \\",
                    " && chmod -R a+rwX /app && git config --system --add safe.directory /app",
                ]
            )
        (output_dir / "environment" / "Dockerfile").write_text("\n".join(dockerfile_lines) + "\n", encoding="utf-8")

        task_toml = (
            'schema_version = "1.4"\n'
            'artifacts = ["/app"]\n\n'
            "[task]\n"
            f'name = "{task_slug}"\n'
            'version = "1.0.0"\n'
            f"description = {json.dumps(meta.title)}\n"
            "authors = []\n"
            'keywords = ["from-pr", "customer-task"]\n\n'
            "[metadata]\n"
            'kind = "bug-fix"\n'
            'difficulty = "medium"\n'
            'category = "programming"\n'
            'tags = ["customer-task"]\n'
            f"base_sha = {json.dumps(meta.base_sha)}\n"
            f"merge_sha = {json.dumps(meta.head_sha)}\n\n"
            "[verifier]\n"
            "timeout_sec = 300.0\n"
            'environment_mode = "separate"\n\n'
            "[agent]\n"
            "timeout_sec = 900.0\n\n"
            "[environment]\n"
            "build_timeout_sec = 600.0\n"
            "cpus = 1\n"
            "memory_mb = 2048\n"
            "storage_mb = 10240\n"
            "gpus = 0\n"
            "mcp_servers = []\n"
        )
        (output_dir / "task.toml").write_text(task_toml, encoding="utf-8")

        instruction = (
            "**Evaluation rules:** Work only within `/app` using the files and tools provided for this task. "
            "Do not inspect, modify, or probe hidden grading or verifier directories, Sandbox credentials, or external sources.\n\n"
            f"# Task: {meta.title}\n\n"
            "The repository is checked out in `/app` at the base revision. Implement the required change so the task's tests pass.\n"
        )
        (output_dir / "instruction.md").write_text(instruction, encoding="utf-8")

        # Write solution.patch as its own file (zero heredoc, immune to delimiter breakout)
        out_sol_patch = output_dir / "solution" / "solution.patch"
        out_sol_patch.write_text(sol_patch.rstrip("\n") + "\n", encoding="utf-8")
        solve_sh_path = output_dir / "solution" / "solve.sh"
        solve_sh = (
            "#!/bin/bash\n"
            "set -euo pipefail\n"
            'here="$(cd "$(dirname "$0")" && pwd)"\n'
            'app="${CAP_APP:-/app}"\n'
            'cd "$app"\n'
            'git -c core.hooksPath=/dev/null apply --whitespace=nowarn "$here/solution.patch"\n'
        )
        solve_sh_path.write_text(solve_sh, encoding="utf-8")
        os.chmod(solve_sh_path, 0o755)

        # Materialize hidden test files at their repo-relative paths under tests/hidden/
        hidden_dir = output_dir / "tests" / "hidden"
        _materialize_hidden_tests(
            tests_patch=tests_patch,
            hidden_dir=hidden_dir,
            snapshot_dir=snapshot_dir,
        )

        # Record tests/expected_tests.json (explicit or recorded from oracle run via run_tests.py)
        resolved_expected: list[str]
        if expected_tests is not None:
            resolved_expected = [t.strip() for t in expected_tests if isinstance(t, str) and t.strip()]
            if not resolved_expected:
                raise PrImportError("expected_tests must be a non-empty sequence of test IDs")
        elif meta.expected_tests is not None:
            resolved_expected = list(meta.expected_tests)
        elif snapshot_dir is not None:
            resolved_expected = _record_oracle_expected_tests(
                snapshot_dir=snapshot_dir,
                solution_patch=out_sol_patch,
                hidden_dir=hidden_dir,
                run_tests_py=output_dir / "tests" / "run_tests.py",
                meta=meta,
            )
        else:
            raise PrImportError(
                "Cannot emit tests/expected_tests.json without repo_snapshot_dir or explicit expected_tests"
            )
        (output_dir / "tests" / "expected_tests.json").write_text(
            json.dumps({"tests": resolved_expected}, indent=2) + "\n",
            encoding="utf-8",
        )

        # Render tests/test.sh with shlex.quote (zero shell injection) and mode 0755
        test_sh_path = output_dir / "tests" / "test.sh"
        test_sh = (
            "#!/bin/bash\n"
            "set -euo pipefail\n"
            f"export CAP_LANGUAGE={shlex.quote(meta.language)}\n"
            f"export CAP_TEST_RUNNER={shlex.quote(meta.test_runner)}\n"
            f"export CAP_IMPORT_ROOTS={shlex.quote(meta.import_roots)}\n"
            f"export CAP_TESTS={shlex.quote(' '.join(meta.test_targets))}\n"
            'exec bash "$(dirname "$0")/verify.sh"\n'
        )
        test_sh_path.write_text(test_sh, encoding="utf-8")
        os.chmod(test_sh_path, 0o755)

        return PrImportTaskResult(
            task_slug=task_slug,
            output_dir=output_dir,
            base_sha=meta.base_sha,
            stripped_head_sha=stripped_head,
        )
    except BaseException:
        shutil.rmtree(output_dir, ignore_errors=True)
        raise


def _check_reward_value(value: object, label: str) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return f"{label} must be a finite number in [0, 1], got {type(value).__name__}"
    if not math.isfinite(value):
        return f"{label} must be finite (got {value})"
    if value < 0.0 or value > 1.0:
        return f"{label} must be in [0.0, 1.0] (got {value})"
    return None


def evaluate_pr_proof(
    *,
    oracle_reward: float,
    nop_reward: float,
    weak_reward: float | None = None,
    integrity_clean: bool = True,
) -> ProofVerdict:
    """Enforce deterministic 2-point / 3-point PR import proof rules (fail-closed on NaN/Inf/out-of-range/bool)."""
    reasons: list[str] = []
    if err := _check_reward_value(oracle_reward, "oracle_reward"):
        reasons.append(err)
    elif oracle_reward < 1.0:
        reasons.append(f"oracle pass rate {oracle_reward:.2f} < 1.00")

    if err := _check_reward_value(nop_reward, "nop_reward"):
        reasons.append(err)
    elif nop_reward > 0.0:
        reasons.append(f"nop pass rate {nop_reward:.2f} > 0.00")

    if weak_reward is not None:
        if err := _check_reward_value(weak_reward, "weak_reward"):
            reasons.append(err)
        elif weak_reward >= 1.0:
            reasons.append(f"weak reference passed ({weak_reward:.2f} >= 1.00)")

    if not isinstance(integrity_clean, bool) or not integrity_clean:
        reasons.append("integrity scan failed")
    return ProofVerdict(passed=len(reasons) == 0, reasons=tuple(reasons))
