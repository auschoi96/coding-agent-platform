"""Deterministic Known-Answer Check for Harbor task graders (Row 2 automated check, Release Y).

Runs each task's graders against solutions whose true label is known by construction:
- Known-good (`expected = "pass"`): `reference` (`solution/solve.sh` unchanged).
- Known-bad (`expected = "fail"`):
  - `nop` (Harbor `nop` agent — no edits applied),
  - `weak` (`solution/weak.sh`, when shipped by the task),
  - Deliberately broken copies synthesized deterministically from `solution/solve.sh`:
    - `revert_file`: drops one changed code file from a multi-file fix,
    - `stub_function`: replaces a changed/added function body with `raise NotImplementedError(...)`,
    - `delete_change`: deletes a changed code hunk or executable statement from the fix.

Hard rules:
1. Deterministic, zero LLM calls, zero human labels. Measures false passes strongly on known-bad
   solutions and false fails weakly (reference solution only); the report states this explicitly.
2. Equivalent-mutant exclusions (`empty_diff`, `comment_whitespace_or_docs_only`, `identical_to_nop`)
   are decided STRICTLY from each broken copy's diff BEFORE any grader runs — never because a grader
   passed it (a pass on a valid known-bad copy is the exact false pass being measured).
3. The check (`card.known_answer` on `harbor_gate_results.labels`, design-E8 v3.8) never changes
   any gate verdict or rung, writes zero rows to `harbor_trials` or `harbor_gate_results`, and stores
   its report under `<harbor_runs>/_known_answer/<suite_digest>/report.json` (`cap-eval`-only WRITE_VOLUME).
   `gate.py` verifies provenance before reading: `job_run_id` must belong to the `cap-known-answer` Job
   (via read-only Jobs API) and every recorded case's trial directory and reward must exist on disk.
4. Only explicitly sealed Studio pilots can append a grader-only warning. No gate or agent control verdicts are inferred.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, wait
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from typing import Any, Callable

if "__file__" in globals():
    _HARBOR_DIR = str(Path(__file__).resolve().parents[1])
    if _HARBOR_DIR not in sys.path:
        sys.path.insert(0, _HARBOR_DIR)

KNOWN_ANSWER_VERSION = "1"
EXPECTED_JOB_NAME = "cap-known-answer"
FP_BOUND_NOTE = (
    "upper bound (pre-run exclusions are diff-only: a pass on a broken copy or stub "
    "that the tests never reach counts as a false pass)"
)
HONESTY_CAVEAT = (
    "Deterministic known-answer check (no LLM judge, no human labels): "
    "false-pass rate is an upper bound (exclusions are diff-only, so a pass on a stub the tests never reach "
    "counts as a false pass); measures false passes strongly on known-bad solutions and false fails weakly "
    "(reference solution only)."
)
MUTANT_KINDS = ("reference", "nop", "weak", "revert_file", "stub_function", "delete_change")
KNOWN_BAD_KINDS = ("nop", "weak", "revert_file", "stub_function", "delete_change")
DOC_EXTENSIONS = frozenset({".md", ".txt", ".rst", ".adoc"})
DOC_BASENAMES = frozenset({"license", "copying", "changelog", "readme", "notice"})

_HEX_RE = re.compile(r"^[0-9a-f]{12,64}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
_HEREDOC_START_RE = re.compile(
    r"""^\s*cat\s+(?:>\s*(?P<path1>[^\s<]+)\s*<<-?\s*['"]?(?P<delim1>[A-Za-z0-9_]+)['"]?|<<-?\s*['"]?(?P<delim2>[A-Za-z0-9_]+)['"]?\s*>\s*(?P<path2>[^\s]+))\s*$"""
)
_GIT_APPLY_START_RE = re.compile(
    r"""^\s*git\s+apply\b.*<<-?\s*['"]?(?P<delim>[A-Za-z0-9_]+)['"]?\s*$"""
)
_HUNK_HDR_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$")


@dataclass(frozen=True)
class MutantCase:
    task_name: str
    task_dir: Path
    kind: str  # reference | nop | weak | revert_file | stub_function | delete_change
    expected: str  # "pass" | "fail"
    agent: str  # "oracle" | "nop"
    script_text: str | None  # replacement solution/solve.sh content for oracle runs; None for nop
    target_detail: str = ""


@dataclass(frozen=True)
class ExcludedMutant:
    task_name: str
    kind: str
    reason: str
    detail: str = ""


def _is_doc_path(path: str) -> bool:
    p = Path(path.strip().lstrip("/"))
    if p.suffix.lower() in DOC_EXTENSIONS:
        return True
    return p.stem.lower() in DOC_BASENAMES or p.name.lower() in DOC_BASENAMES


def _is_comment_or_blank(line: str) -> bool:
    s = line.strip()
    if not s:
        return True
    return s.startswith(("#", "//", "/*", "*/", "*", '"""', "'''"))


def classify_mutant_pre_run(
    *,
    kind: str,
    mutated_script: str,
    ref_script: str,
    changed_paths: list[str] | tuple[str, ...],
    diff_lines: list[str] | tuple[str, ...],
    leaves_no_edits_vs_nop: bool = False,
) -> tuple[bool, str | None]:
    """HARD RULE: decide equivalent-mutant exclusion STRICTLY from the broken copy's diff BEFORE any grader runs.

    Never takes grader rewards or outcomes. Excludes:
    - `identical_to_nop`: broken copy leaves zero edits relative to `nop` (already measured by `nop`);
    - `empty_diff`: broken copy is byte-identical to `reference` or has no differing lines;
    - `comment_whitespace_or_docs_only`: every changed path is a doc file or every differing line is blank/comment.
    """
    if leaves_no_edits_vs_nop:
        return False, "identical_to_nop"
    if mutated_script.strip() == ref_script.strip() or not diff_lines:
        return False, "empty_diff"
    if changed_paths and all(_is_doc_path(p) for p in changed_paths):
        return False, "comment_whitespace_or_docs_only"
    if all(_is_comment_or_blank(line) for line in diff_lines):
        return False, "comment_whitespace_or_docs_only"
    return True, None


def _parse_heredocs(script: str) -> list[dict[str, Any]]:
    lines = script.splitlines(keepends=True)
    blocks: list[dict[str, Any]] = []
    i = 0
    while i < len(lines):
        m = _HEREDOC_START_RE.match(lines[i].rstrip("\r\n"))
        if m:
            path = (m.group("path1") or m.group("path2") or "").strip().strip("'\"")
            delim = m.group("delim1") or m.group("delim2")
            body_start = i + 1
            j = body_start
            while j < len(lines) and lines[j].strip() != delim:
                j += 1
            if j < len(lines):
                blocks.append({
                    "path": path,
                    "delim": delim,
                    "start_line": i,
                    "body_start": body_start,
                    "end_line": j,
                    "body": "".join(lines[body_start:j]),
                })
                i = j + 1
                continue
        i += 1
    return blocks


def _parse_git_apply_patch(script: str) -> dict[str, Any] | None:
    lines = script.splitlines(keepends=True)
    for i, line in enumerate(lines):
        m = _GIT_APPLY_START_RE.match(line.rstrip("\r\n"))
        if not m:
            continue
        delim = m.group("delim")
        j = i + 1
        while j < len(lines) and lines[j].strip() != delim:
            j += 1
        if j >= len(lines):
            return None
        patch_lines = lines[i + 1 : j]
        # Split patch into per-file sections starting at `diff --git a/... b/...`
        file_sections: list[dict[str, Any]] = []
        cur_header: list[str] = []
        cur_hunks: list[list[str]] = []
        cur_hunk: list[str] | None = None
        cur_path: str | None = None

        def _flush_file() -> None:
            nonlocal cur_header, cur_hunks, cur_hunk, cur_path
            if cur_hunk is not None:
                cur_hunks.append(cur_hunk)
            if cur_path is not None:
                file_sections.append({
                    "path": cur_path,
                    "header": cur_header,
                    "hunks": cur_hunks,
                })
            cur_header, cur_hunks, cur_hunk, cur_path = [], [], None, None

        for pl in patch_lines:
            if pl.startswith("diff --git "):
                _flush_file()
                parts = pl.strip().split()
                b_part = parts[-1] if len(parts) >= 4 else ""
                cur_path = b_part[2:] if b_part.startswith("b/") else b_part
                cur_header.append(pl)
            elif cur_path is not None and pl.startswith("@@ "):
                if cur_hunk is not None:
                    cur_hunks.append(cur_hunk)
                cur_hunk = [pl]
            elif cur_hunk is not None:
                cur_hunk.append(pl)
            elif cur_path is not None:
                cur_header.append(pl)
        _flush_file()
        return {
            "lines": lines,
            "patch_start": i + 1,
            "patch_end": j,
            "delim": delim,
            "files": file_sections,
        }
    return None


def _rebuild_git_apply_script(parsed: dict[str, Any], file_sections: list[dict[str, Any]]) -> str:
    patch_out: list[str] = []
    for fs in file_sections:
        if not fs["hunks"]:
            continue
        patch_out.extend(fs["header"])
        for h in fs["hunks"]:
            patch_out.extend(h)
    lines = parsed["lines"]
    return "".join(lines[: parsed["patch_start"]] + patch_out + lines[parsed["patch_end"] :])


def _stub_python_source(source: str) -> tuple[str | None, str, list[str]]:
    """Replace one Python function body with `raise NotImplementedError(...)` via AST.
    Returns `(mutated_source, target_func_name, removed_body_lines)`."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return None, "", []
    funcs: list[ast.FunctionDef | ast.AsyncFunctionDef] = [
        n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
    ]
    if not funcs:
        return None, "", []
    # Prefer a non-dunder public/helper function over __init__ when multiple exist.
    funcs.sort(key=lambda n: (n.name.startswith("__") and n.name.endswith("__"), n.lineno))
    target = funcs[0]
    src_lines = source.splitlines(keepends=True)
    if not target.body:
        return None, "", []
    first_stmt = target.body[0]
    # Keep docstring if present and another statement exists; otherwise stub the whole body.
    start_stmt = target.body[1] if (
        len(target.body) > 1
        and isinstance(first_stmt, ast.Expr)
        and isinstance(first_stmt.value, ast.Constant)
        and isinstance(first_stmt.value.value, str)
    ) else first_stmt
    body_start_idx = start_stmt.lineno - 1
    body_end_idx = (target.end_lineno or target.body[-1].lineno)
    indent = " " * start_stmt.col_offset
    removed = [ln.rstrip("\r\n") for ln in src_lines[body_start_idx:body_end_idx]]
    stub_line = f'{indent}raise NotImplementedError("known-answer mutant: stubbed {target.name}")\n'
    mutated = "".join(src_lines[:body_start_idx] + [stub_line] + src_lines[body_end_idx:])
    return mutated, target.name, removed


def _delete_python_statement(source: str) -> tuple[str | None, str, list[str]]:
    """Delete one executable statement (or neutralize a single return) in the first Python function via AST."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return None, "", []
    funcs: list[ast.FunctionDef | ast.AsyncFunctionDef] = [
        n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
    ]
    if not funcs:
        return None, "", []
    funcs.sort(key=lambda n: (n.name.startswith("__") and n.name.endswith("__"), n.lineno))
    target = funcs[0]
    exec_stmts = [
        st for st in target.body
        if not (isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str))
    ]
    if not exec_stmts:
        return None, "", []
    src_lines = source.splitlines(keepends=True)
    victim = exec_stmts[-1]
    start_idx = victim.lineno - 1
    end_idx = victim.end_lineno or victim.lineno
    removed = [ln.rstrip("\r\n") for ln in src_lines[start_idx:end_idx]]
    indent = " " * victim.col_offset
    if len(exec_stmts) == 1:
        replacement = f"{indent}return None\n" if isinstance(victim, ast.Return) else f"{indent}pass\n"
        mutated = "".join(src_lines[:start_idx] + [replacement] + src_lines[end_idx:])
    else:
        mutated = "".join(src_lines[:start_idx] + src_lines[end_idx:])
    return mutated, target.name, removed


def _extract_patch_python_func(file_section: dict[str, Any]) -> tuple[str | None, list[str]]:
    """Find a Python function name touched by a unified-diff file section and its changed code lines."""
    func_name: str | None = None
    changed_code: list[str] = []
    for hunk in file_section["hunks"]:
        hdr = _HUNK_HDR_RE.match(hunk[0].rstrip("\r\n"))
        if hdr and func_name is None:
            ctx = hdr.group(5) or ""
            m_ctx = re.search(r"\bdef\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(", ctx)
            if m_ctx:
                func_name = m_ctx.group(1)
        for ln in hunk[1:]:
            if ln.startswith("+") and not ln.startswith("+++"):
                content = ln[1:].rstrip("\r\n")
                if not _is_comment_or_blank(content):
                    changed_code.append(content)
                if func_name is None:
                    m_def = re.match(r"^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(", content)
                    if m_def:
                        func_name = m_def.group(1)
    return func_name, changed_code


def _drop_one_added_code_line_in_hunk(hunk: list[str]) -> tuple[list[str] | None, str]:
    """Drop the last non-comment added line (`+...`) from a unified diff hunk and update the @@ +count header."""
    hdr = _HUNK_HDR_RE.match(hunk[0].rstrip("\r\n"))
    if not hdr:
        return None, ""
    old_start, old_cnt, new_start, new_cnt, tail = (
        int(hdr.group(1)),
        int(hdr.group(2)) if hdr.group(2) is not None else 1,
        int(hdr.group(3)),
        int(hdr.group(4)) if hdr.group(4) is not None else 1,
        hdr.group(5) or "",
    )
    add_indices = [
        idx for idx in range(1, len(hunk))
        if hunk[idx].startswith("+") and not hunk[idx].startswith("+++") and not _is_comment_or_blank(hunk[idx][1:])
    ]
    if len(add_indices) < 2:
        return None, ""
    victim_idx = add_indices[-1]
    dropped = hunk[victim_idx][1:].rstrip("\r\n")
    new_hdr = f"@@ -{old_start},{old_cnt} +{new_start},{max(0, new_cnt - 1)} @@{tail}\n"
    return [new_hdr, *hunk[1:victim_idx], *hunk[victim_idx + 1 :]], dropped


def _post_apply_python_stub_snippet(rel_path: str, func_name: str) -> str:
    """Deterministic Python AST stubber appended to `solve.sh` for git-apply tasks."""
    safe_path = json.dumps(rel_path)
    safe_fn = json.dumps(func_name)
    return (
        "\npython3 - <<'CAP_KA_STUB_EOF'\n"
        "import ast\n"
        "from pathlib import Path\n"
        f"p = Path({safe_path})\n"
        "src = p.read_text(encoding='utf-8')\n"
        "tree = ast.parse(src)\n"
        f"target = next((n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == {safe_fn}), None)\n"
        "assert target is not None and target.body\n"
        "lines = src.splitlines(keepends=True)\n"
        "first = target.body[0]\n"
        "start = target.body[1] if (len(target.body) > 1 and isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str)) else first\n"
        "indent = ' ' * start.col_offset\n"
        f"stub = indent + 'raise NotImplementedError(\"known-answer mutant: stubbed {func_name}\")\\n'\n"
        "p.write_text(''.join(lines[:start.lineno - 1] + [stub] + lines[(target.end_lineno or target.body[-1].lineno):]), encoding='utf-8')\n"
        "CAP_KA_STUB_EOF\n"
    )


def generate_task_cases(task_name: str, task_dir: Path) -> tuple[list[MutantCase], list[ExcludedMutant]]:
    """Build deterministic known-good and known-bad cases for one Harbor task, with strict pre-run mutant exclusion."""
    solve_path = task_dir / "solution" / "solve.sh"
    if not solve_path.is_file():
        raise ValueError(f"task {task_name!r} has no solution/solve.sh at {solve_path}")
    ref_script = solve_path.read_text(encoding="utf-8")

    cases: list[MutantCase] = [
        MutantCase(task_name=task_name, task_dir=task_dir, kind="reference", expected="pass", agent="oracle", script_text=ref_script),
        MutantCase(task_name=task_name, task_dir=task_dir, kind="nop", expected="fail", agent="nop", script_text=None),
    ]
    excluded: list[ExcludedMutant] = []

    weak_path = task_dir / "solution" / "weak.sh"
    if weak_path.is_file():
        weak_text = weak_path.read_text(encoding="utf-8")
        keep_w, reason_w = classify_mutant_pre_run(
            kind="weak",
            mutated_script=weak_text,
            ref_script=ref_script,
            changed_paths=["solution/weak.sh"],
            diff_lines=[ln for ln in weak_text.splitlines() if ln not in set(ref_script.splitlines())] or weak_text.splitlines(),
            leaves_no_edits_vs_nop=(not weak_text.strip()),
        )
        if keep_w:
            cases.append(MutantCase(task_name=task_name, task_dir=task_dir, kind="weak", expected="fail", agent="oracle", script_text=weak_text))
        else:
            excluded.append(ExcludedMutant(task_name=task_name, kind="weak", reason=reason_w or "empty_diff"))

    patch = _parse_git_apply_patch(ref_script)
    heredocs = _parse_heredocs(ref_script) if patch is None else []

    if patch is not None:
        all_files = patch["files"]
        code_files = [f for f in all_files if not _is_doc_path(f["path"])]
        # 1. revert_file
        if not code_files:
            excluded.append(ExcludedMutant(task_name=task_name, kind="revert_file", reason="comment_whitespace_or_docs_only"))
        elif len(code_files) == 1 and len(all_files) == 1:
            excluded.append(ExcludedMutant(task_name=task_name, kind="revert_file", reason="identical_to_nop", detail=code_files[0]["path"]))
        else:
            victim = code_files[0]
            remaining = [f for f in all_files if f is not victim]
            mut_script = _rebuild_git_apply_script(patch, remaining)
            removed_lines = [ln[1:].rstrip("\r\n") for h in victim["hunks"] for ln in h[1:] if ln.startswith(("+", "-"))]
            keep, reason = classify_mutant_pre_run(
                kind="revert_file",
                mutated_script=mut_script,
                ref_script=ref_script,
                changed_paths=[victim["path"]],
                diff_lines=removed_lines,
                leaves_no_edits_vs_nop=(not remaining),
            )
            if keep:
                cases.append(MutantCase(
                    task_name=task_name, task_dir=task_dir, kind="revert_file", expected="fail", agent="oracle",
                    script_text=mut_script, target_detail=victim["path"],
                ))
            else:
                excluded.append(ExcludedMutant(task_name=task_name, kind="revert_file", reason=reason or "empty_diff", detail=victim["path"]))

        # 2. stub_function
        stubbed = False
        for fs in code_files:
            if not fs["path"].endswith(".py"):
                continue
            fn_name, changed_code = _extract_patch_python_func(fs)
            if fn_name and changed_code:
                mut_script = ref_script.rstrip("\n") + "\n" + _post_apply_python_stub_snippet(fs["path"], fn_name)
                keep, reason = classify_mutant_pre_run(
                    kind="stub_function",
                    mutated_script=mut_script,
                    ref_script=ref_script,
                    changed_paths=[fs["path"]],
                    diff_lines=[f"stub:{fs['path']}:{fn_name}", *changed_code],
                )
                if keep:
                    cases.append(MutantCase(
                        task_name=task_name, task_dir=task_dir, kind="stub_function", expected="fail", agent="oracle",
                        script_text=mut_script, target_detail=f"{fs['path']}:{fn_name}",
                    ))
                else:
                    excluded.append(ExcludedMutant(task_name=task_name, kind="stub_function", reason=reason or "empty_diff"))
                stubbed = True
                break
        if not stubbed:
            excluded.append(ExcludedMutant(
                task_name=task_name, kind="stub_function",
                reason="comment_whitespace_or_docs_only" if not code_files else "empty_diff",
                detail="no stubbable Python function in patch",
            ))

        # 3. delete_change
        if not code_files:
            excluded.append(ExcludedMutant(task_name=task_name, kind="delete_change", reason="comment_whitespace_or_docs_only"))
        else:
            total_code_hunks = sum(len(f["hunks"]) for f in code_files)
            if total_code_hunks >= 2:
                # Drop last hunk from last code file that has hunks
                target_f = next(f for f in reversed(code_files) if f["hunks"])
                dropped_hunk = target_f["hunks"][-1]
                new_files = [
                    ({**f, "hunks": f["hunks"][:-1]} if f is target_f else f)
                    for f in all_files
                ]
                mut_script = _rebuild_git_apply_script(patch, new_files)
                diff_lines = [ln[1:].rstrip("\r\n") for ln in dropped_hunk[1:] if ln.startswith(("+", "-"))]
                keep, reason = classify_mutant_pre_run(
                    kind="delete_change",
                    mutated_script=mut_script,
                    ref_script=ref_script,
                    changed_paths=[target_f["path"]],
                    diff_lines=diff_lines,
                    leaves_no_edits_vs_nop=all(not f["hunks"] for f in new_files),
                )
                if keep:
                    cases.append(MutantCase(
                        task_name=task_name, task_dir=task_dir, kind="delete_change", expected="fail", agent="oracle",
                        script_text=mut_script, target_detail=target_f["path"],
                    ))
                else:
                    excluded.append(ExcludedMutant(task_name=task_name, kind="delete_change", reason=reason or "empty_diff", detail=target_f["path"]))
            else:
                target_f = code_files[0]
                new_hunk, dropped_line = _drop_one_added_code_line_in_hunk(target_f["hunks"][0])
                if new_hunk is None:
                    excluded.append(ExcludedMutant(task_name=task_name, kind="delete_change", reason="identical_to_nop", detail=target_f["path"]))
                else:
                    new_files = [({**f, "hunks": [new_hunk]} if f is target_f else f) for f in all_files]
                    mut_script = _rebuild_git_apply_script(patch, new_files)
                    keep, reason = classify_mutant_pre_run(
                        kind="delete_change",
                        mutated_script=mut_script,
                        ref_script=ref_script,
                        changed_paths=[target_f["path"]],
                        diff_lines=[dropped_line],
                    )
                    if keep:
                        cases.append(MutantCase(
                            task_name=task_name, task_dir=task_dir, kind="delete_change", expected="fail", agent="oracle",
                            script_text=mut_script, target_detail=target_f["path"],
                        ))
                    else:
                        excluded.append(ExcludedMutant(task_name=task_name, kind="delete_change", reason=reason or "empty_diff", detail=target_f["path"]))

    elif heredocs:
        src_lines = ref_script.splitlines(keepends=True)
        code_blocks = [b for b in heredocs if not _is_doc_path(b["path"])]

        # 1. revert_file
        if not code_blocks:
            excluded.append(ExcludedMutant(task_name=task_name, kind="revert_file", reason="comment_whitespace_or_docs_only"))
        elif len(code_blocks) == 1 and len(heredocs) == 1:
            excluded.append(ExcludedMutant(task_name=task_name, kind="revert_file", reason="identical_to_nop", detail=code_blocks[0]["path"]))
        else:
            victim = code_blocks[0]
            mut_script = "".join(src_lines[: victim["start_line"]] + src_lines[victim["end_line"] + 1 :])
            keep, reason = classify_mutant_pre_run(
                kind="revert_file",
                mutated_script=mut_script,
                ref_script=ref_script,
                changed_paths=[victim["path"]],
                diff_lines=victim["body"].splitlines(),
                leaves_no_edits_vs_nop=(len(heredocs) <= 1),
            )
            if keep:
                cases.append(MutantCase(
                    task_name=task_name, task_dir=task_dir, kind="revert_file", expected="fail", agent="oracle",
                    script_text=mut_script, target_detail=victim["path"],
                ))
            else:
                excluded.append(ExcludedMutant(task_name=task_name, kind="revert_file", reason=reason or "empty_diff", detail=victim["path"]))

        # 2. stub_function
        stub_done = False
        for blk in code_blocks:
            if not blk["path"].endswith(".py"):
                continue
            mut_body, fn_name, removed = _stub_python_source(blk["body"])
            if mut_body is not None:
                mut_script = "".join(src_lines[: blk["body_start"]] + [mut_body] + src_lines[blk["end_line"] :])
                keep, reason = classify_mutant_pre_run(
                    kind="stub_function",
                    mutated_script=mut_script,
                    ref_script=ref_script,
                    changed_paths=[blk["path"]],
                    diff_lines=removed,
                )
                if keep:
                    cases.append(MutantCase(
                        task_name=task_name, task_dir=task_dir, kind="stub_function", expected="fail", agent="oracle",
                        script_text=mut_script, target_detail=f"{blk['path']}:{fn_name}",
                    ))
                else:
                    excluded.append(ExcludedMutant(task_name=task_name, kind="stub_function", reason=reason or "empty_diff", detail=blk["path"]))
                stub_done = True
                break
        if not stub_done:
            excluded.append(ExcludedMutant(
                task_name=task_name, kind="stub_function",
                reason="comment_whitespace_or_docs_only" if not code_blocks else "empty_diff",
                detail="no stubbable Python function in heredoc",
            ))

        # 3. delete_change
        del_done = False
        for blk in code_blocks:
            if blk["path"].endswith(".py"):
                mut_body, fn_name, removed = _delete_python_statement(blk["body"])
                if mut_body is not None:
                    mut_script = "".join(src_lines[: blk["body_start"]] + [mut_body] + src_lines[blk["end_line"] :])
                    keep, reason = classify_mutant_pre_run(
                        kind="delete_change",
                        mutated_script=mut_script,
                        ref_script=ref_script,
                        changed_paths=[blk["path"]],
                        diff_lines=removed,
                    )
                    if keep:
                        cases.append(MutantCase(
                            task_name=task_name, task_dir=task_dir, kind="delete_change", expected="fail", agent="oracle",
                            script_text=mut_script, target_detail=f"{blk['path']}:{fn_name}",
                        ))
                    else:
                        excluded.append(ExcludedMutant(task_name=task_name, kind="delete_change", reason=reason or "empty_diff", detail=blk["path"]))
                    del_done = True
                    break
        if not del_done:
            excluded.append(ExcludedMutant(
                task_name=task_name, kind="delete_change",
                reason="comment_whitespace_or_docs_only" if not code_blocks else "empty_diff",
                detail="no deletable code statement in heredoc",
            ))
    else:
        for kind in ("revert_file", "stub_function", "delete_change"):
            excluded.append(ExcludedMutant(task_name=task_name, kind=kind, reason="empty_diff", detail="unparsed solve.sh format"))

    return cases, excluded


def _task_tree_checksum(task_dir: Path) -> str:
    h = hashlib.sha256()
    for p in sorted(task_dir.rglob("*")):
        if p.is_file() and not p.is_symlink():
            rel = p.relative_to(task_dir).as_posix()
            h.update(rel.encode("utf-8") + b"\x00" + hashlib.sha256(p.read_bytes()).hexdigest().encode("ascii") + b"\n")
    return h.hexdigest()


def resolve_suite_tasks(code_dir: Path, suite: str, *, require_all: bool = False) -> tuple[list[tuple[str, Path]], str]:
    """Resolve a suite YAML strictly inside `code_dir` into `(non_canary_tasks, fallback_suite_digest)`."""
    import yaml
    from cap_harbor import plain_yaml

    code_root = Path(code_dir).resolve()
    raw_suite = str(suite or "").strip()
    if not raw_suite or raw_suite.startswith("/") or ".." in Path(raw_suite).parts:
        raise ValueError(f"invalid suite path {suite!r}: must be relative inside code_dir without '..'")
    suite_path = code_root / raw_suite
    if suite_path.is_symlink() or not suite_path.is_file():
        raise ValueError(f"suite file not found or symlink: {suite_path}")
    suite_resolved = suite_path.resolve()
    if code_root not in suite_resolved.parents:
        raise ValueError(f"suite path escapes code_dir: {suite_path}")
    raw_text = suite_resolved.read_text(encoding="utf-8")
    if probs := plain_yaml.problems(raw_text):
        raise ValueError(f"suite YAML is not plain YAML: {'; '.join(probs)}")
    doc = yaml.safe_load(raw_text) or {}
    raw_tasks = doc.get("tasks") if isinstance(doc, dict) else None
    if not isinstance(raw_tasks, list) or not raw_tasks:
        raise ValueError(f"suite {suite!r} lists no tasks")

    # Resolve canaries via gate.suite_profile/canaries_of so canaries stay excluded from suite_digest & check.
    if str(code_root) not in sys.path:
        sys.path.insert(0, str(code_root))
    import gate as gate_mod

    _, profile = gate_mod.suite_profile(str(code_root), raw_suite)
    if require_all and profile.get("canaries", []) != []:
        raise ValueError("Studio pilots require a reference for every installed case.")
    resolved: list[tuple[str, Path]] = []
    for entry in raw_tasks:
        rel_p = entry.get("path") if isinstance(entry, dict) else (entry if isinstance(entry, str) else "")
        rel_p = str(rel_p or "").strip()
        if not rel_p or rel_p.startswith("/") or ".." in Path(rel_p).parts:
            raise ValueError(f"invalid task path {rel_p!r} in suite {suite!r}")
        tdir = code_root / rel_p
        if tdir.is_symlink() or not tdir.is_dir():
            raise ValueError(f"task directory not found or symlink: {tdir}")
        tdir_res = tdir.resolve()
        if code_root not in tdir_res.parents:
            raise ValueError(f"task directory escapes code_dir: {tdir}")
        tname = tdir_res.name
        resolved.append((tname, tdir_res))

    canaries = gate_mod.canaries_of(profile, {name for name, _ in resolved})
    non_canary = [(n, d) for n, d in resolved if n not in canaries]
    active = non_canary if non_canary else resolved
    checksums = sorted({_task_tree_checksum(d) for _, d in active})
    digest = hashlib.sha256("\n".join(checksums).encode("utf-8")).hexdigest()
    return active, digest


def compute_check_version(suite_digest: str, case_keys: list[str]) -> str:
    payload = "\n".join([f"v={KNOWN_ANSWER_VERSION}", f"suite={suite_digest}", *sorted(case_keys)])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]


def _fmt_ci(interval: tuple[float, float] | None) -> str:
    return "na" if interval is None else f"{interval[0]:.3f}-{interval[1]:.3f}"


def summarize_known_answer(
    results: list[dict[str, Any]],
    excluded: list[dict[str, Any]],
    *,
    suite_digest: str,
    version: str | None = None,
) -> dict[str, Any]:
    """Summarize known-answer grader outcomes into exact Clopper-Pearson intervals, per-kind counts, and card label."""
    from cap_harbor.faithfulness import clopper_pearson

    bad_tested = bad_fp = 0
    good_tested = good_fn = 0
    errors = 0
    by_kind: dict[str, dict[str, int]] = {
        k: {"tested": 0, "passed": 0, "failed": 0, "error": 0, "excluded": 0}
        for k in MUTANT_KINDS
    }
    for ex in excluded:
        k = str(ex.get("kind") or "")
        if k in by_kind:
            by_kind[k]["excluded"] += 1

    for r in results:
        k = str(r.get("kind") or "")
        slot = by_kind.setdefault(k, {"tested": 0, "passed": 0, "failed": 0, "error": 0, "excluded": 0})
        if r.get("error") or r.get("reward") is None:
            errors += 1
            slot["error"] += 1
            continue
        passed = float(r["reward"]) >= 1.0
        slot["tested"] += 1
        if passed:
            slot["passed"] += 1
        else:
            slot["failed"] += 1
        if r.get("expected") == "fail":
            bad_tested += 1
            if passed:
                bad_fp += 1
        elif r.get("expected") == "pass":
            good_tested += 1
            if not passed:
                good_fn += 1

    fp_ci = clopper_pearson(bad_fp, bad_tested)
    fn_ci = clopper_pearson(good_fn, good_tested)
    missed_by_kind = {
        k: by_kind[k]["passed"]
        for k in KNOWN_BAD_KINDS
        if k in by_kind and by_kind[k]["passed"] > 0
    }
    excluded_by_reason = dict(sorted(Counter(str(ex.get("reason") or "unknown") for ex in excluded).items()))
    ver = version or compute_check_version(
        suite_digest,
        [f"{r.get('task')}:{r.get('kind')}" for r in results] + [f"ex:{e.get('task')}:{e.get('kind')}" for e in excluded],
    )
    summary = {
        "suite_digest": suite_digest,
        "version": ver,
        "caveat": HONESTY_CAVEAT,
        "fp_bound": "upper",
        "fp_note": FP_BOUND_NOTE,
        "known_bad": bad_tested,
        "fp": bad_fp,
        "fp_ci": list(fp_ci) if fp_ci is not None else None,
        "known_good": good_tested,
        "fn": good_fn,
        "fn_ci": list(fn_ci) if fn_ci is not None else None,
        "errors": errors,
        "excluded_count": len(excluded),
        "excluded_by_reason": excluded_by_reason,
        "excluded": list(excluded),
        "by_kind": by_kind,
        "missed_by_kind": missed_by_kind,
    }
    summary["label"] = label_of(summary)
    return summary


def label_of(summary: dict[str, Any] | None) -> str:
    """Format `card.known_answer` (design-E8 v3.8):
    `suite=<digest12>;known_bad=<n>;fp=<x>/<n>;fp_ci=<lo>-<hi>;fp_bound=upper;known_good=<m>;fn=<y>/<m>;fn_ci=<lo>-<hi>;excluded=<e>;version=<hash12>`
    or `"none"` when no known-answer summary exists. `fp` is an upper bound because pre-run exclusions are diff-only."""
    if not isinstance(summary, dict):
        return "none"
    known_bad = int(summary.get("known_bad") or 0)
    known_good = int(summary.get("known_good") or 0)
    if known_bad == 0 and known_good == 0:
        return "none"
    digest = str(summary.get("suite_digest") or "").strip()[:12]
    ver = str(summary.get("version") or "").strip()[:12]
    if not digest or not ver:
        return "none"
    fp = int(summary.get("fp") or 0)
    fn = int(summary.get("fn") or 0)
    raw_fp_ci = summary.get("fp_ci")
    raw_fn_ci = summary.get("fn_ci")
    fp_ci = (float(raw_fp_ci[0]), float(raw_fp_ci[1])) if isinstance(raw_fp_ci, (list, tuple)) and len(raw_fp_ci) == 2 else None
    fn_ci = (float(raw_fn_ci[0]), float(raw_fn_ci[1])) if isinstance(raw_fn_ci, (list, tuple)) and len(raw_fn_ci) == 2 else None
    excluded = int(summary.get("excluded_count") or 0)
    return ";".join([
        f"suite={digest}",
        f"known_bad={known_bad}",
        f"fp={fp}/{known_bad}",
        f"fp_ci={_fmt_ci(fp_ci)}",
        "fp_bound=upper",
        f"known_good={known_good}",
        f"fn={fn}/{known_good}",
        f"fn_ci={_fmt_ci(fn_ci)}",
        f"excluded={excluded}",
        f"version={ver}",
    ])


def _extract_job_run_id(doc: dict[str, Any]) -> int | None:
    """Extract a positive integer Databricks Job run ID from `doc['job_run_id']` or `check_id` (`job-<int>`)."""
    raw = doc.get("job_run_id")
    if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0:
        return raw
    if isinstance(raw, str) and re.fullmatch(r"[1-9][0-9]*", raw.strip()):
        return int(raw.strip())
    cid = str(doc.get("check_id") or "").strip()
    if m := re.fullmatch(r"(?:job-)?([1-9][0-9]*)", cid):
        return int(m.group(1))
    return None


def verify_cap_known_answer_job_run(run_id: int, *, expected_run_as: str | None = None) -> tuple[bool, str]:
    """Read-only Databricks Jobs API check (as cap-eval): verify `run_id` is a real `cap-known-answer` Job run
    executed as `cap-eval` (never a user-owned impostor Job of the same display name, and never a one-time submit)."""
    if not isinstance(run_id, int) or isinstance(run_id, bool) or run_id <= 0:
        return False, f"invalid job_run_id {run_id!r}"
    try:
        from databricks.sdk import WorkspaceClient

        w = WorkspaceClient()
        run = w.jobs.get_run(run_id=run_id)
        job_id = getattr(run, "job_id", None)
        if not job_id:
            return False, f"run {run_id} has no job_id (one-time jobs submit is refused)"
        job = w.jobs.get(job_id=job_id)
        settings = getattr(job, "settings", None)
        job_name = str(getattr(settings, "name", None) or "").strip()
        if job_name != EXPECTED_JOB_NAME:
            return False, f"run {run_id} belongs to job {job_name!r}, expected {EXPECTED_JOB_NAME!r}"
        # M17 11:01Z should: Job display names aren't unique — verify run_as is a service principal matching cap-eval.
        run_as = getattr(settings, "run_as", None) or getattr(run, "run_as", None)
        sp_name = str(getattr(run_as, "service_principal_name", None) or "").strip()
        user_name = str(getattr(run_as, "user_name", None) or "").strip()
        if user_name or not sp_name:
            return False, f"run {run_id} job {job_id} is not run_as a service principal (user_name={user_name!r})"
        if expected_run_as and sp_name != expected_run_as.strip():
            return False, f"run {run_id} job {job_id} run_as {sp_name!r} != expected cap-eval {expected_run_as!r}"
        return True, f"verified {EXPECTED_JOB_NAME} job_id={job_id} run_id={run_id} run_as={sp_name}"
    except Exception as exc:  # noqa: BLE001 - fail closed on any API/auth error
        return False, f"jobs api provenance check failed: {type(exc).__name__}: {exc}"


def verify_report_provenance(
    known_answer_dir: Path,
    doc: dict[str, Any],
    *,
    verify_job_run: Callable[[int], tuple[bool, str]] | None = None,
    expected_run_as: str | None = None,
) -> tuple[bool, str]:
    """Fail-closed provenance check for a known-answer `report.json` (M17 anti-forgery MUST):
    1. `check_id` is a valid safe ID and carries a positive integer Databricks `job_run_id`.
    2. `verify_job_run(job_run_id)` confirms the run belongs to the `cap-known-answer` Job run as `cap-eval`.
    3. `<known_answer_dir>/_runs/<check_id>/<case.run_id>/` exists on disk (no symlinks / traversal) with a
       Harbor `result.json` and matching `verifier/reward.txt` for every recorded case, and top-level counts
       match `results`."""
    from cap_harbor import benchmark_gen as bg

    check_id = str(doc.get("check_id") or "").strip()
    if not check_id or not _SAFE_ID_RE.fullmatch(check_id):
        return False, f"missing or invalid check_id {check_id!r}"
    job_run_id = _extract_job_run_id(doc)
    if job_run_id is None:
        return False, f"missing numeric job_run_id for check_id {check_id!r}"
    if verify_job_run is not None:
        ok, why = verify_job_run(job_run_id)
    else:
        ok, why = verify_cap_known_answer_job_run(job_run_id, expected_run_as=expected_run_as)
    if not ok:
        return False, f"job provenance rejected: {why}"

    runs_base_path = known_answer_dir / "_runs"
    if runs_base_path.is_symlink() or not runs_base_path.is_dir():
        return False, f"missing trial runs directory {runs_base_path}"
    runs_base = runs_base_path.resolve()
    runs_dir_path = runs_base_path / check_id
    if runs_dir_path.is_symlink() or not runs_dir_path.is_dir():
        return False, f"missing trial runs directory for check_id {check_id!r}"
    runs_dir = runs_dir_path.resolve()
    if runs_dir.parent != runs_base:
        return False, f"check_id {check_id!r} escapes _runs root"

    results = doc.get("results")
    if not isinstance(results, list) or not results:
        return False, "report.json has no recorded trial results"

    recomp_bad = 0
    recomp_fp = 0
    recomp_good = 0
    recomp_fn = 0
    for item in results:
        if not isinstance(item, dict):
            return False, "malformed result entry in report.json"
        case_run_id = str(item.get("run_id") or "").strip()
        if not case_run_id or not _SAFE_ID_RE.fullmatch(case_run_id):
            return False, f"invalid case run_id {case_run_id!r}"
        case_dir_path = runs_dir_path / case_run_id
        if case_dir_path.is_symlink() or not case_dir_path.is_dir():
            return False, f"missing trial directory for case {case_run_id!r}"
        case_dir = case_dir_path.resolve()
        if case_dir.parent != runs_dir:
            return False, f"case run_id {case_run_id!r} escapes check_id runs dir"
        result_jsons = [p for p in case_dir.glob("*/*/result.json") if not p.is_symlink() and p.is_file()]
        if not result_jsons:
            return False, f"trial directory {case_run_id!r} has no Harbor result.json"
        if item.get("error") or item.get("reward") is None:
            continue
        rew_doc = bg._read_reward(case_dir)
        disk_reward = bg._finite_proof_num(rew_doc, "reward")
        try:
            rep_reward = float(item["reward"])
        except (TypeError, ValueError):
            return False, f"non-numeric reward in report for {case_run_id!r}"
        if disk_reward is None or abs(disk_reward - rep_reward) > 1e-9:
            return False, f"reward mismatch for {case_run_id!r}: report={rep_reward!r} disk={disk_reward!r}"
        from cap_harbor.benchmark_metrics import complete_studio_control
        if not complete_studio_control(
            rew_doc, require_evidence=item.get("studio_observations") is True, reference=item.get("kind") == "reference",
            protected=item.get("protected_question") is True,
        ):
            return False, f"incomplete Studio verifier evidence for {case_run_id!r}"
        passed = rep_reward >= 1.0
        if item.get("expected") == "fail":
            recomp_bad += 1
            if passed:
                recomp_fp += 1
        elif item.get("expected") == "pass":
            recomp_good += 1
            if not passed:
                recomp_fn += 1

    if (
        int(doc.get("known_bad") or 0) != recomp_bad
        or int(doc.get("fp") or 0) != recomp_fp
        or int(doc.get("known_good") or 0) != recomp_good
        or int(doc.get("fn") or 0) != recomp_fn
    ):
        return False, "summary counts in report.json do not match verified trial results"
    return True, f"provenance verified ({why}; {len(results)} trial dirs checked)"


def load_label_for_suite(
    known_answer_dir: Path | str | None,
    suite_digest: str | None,
    *,
    verify_job_run: Callable[[int], tuple[bool, str]] | None = None,
    expected_run_as: str | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """Read `<known_answer_dir>/<suite_digest>/report.json` after verifying Jobs API + trial-dir provenance.
    Report-only; fails closed to `("none", None)` if missing, corrupt, wrong Job/run_as, or forged."""
    if not known_answer_dir or not suite_digest:
        return "none", None
    digest = str(suite_digest).strip().lower()
    if not _HEX_RE.fullmatch(digest):
        return "none", None
    base = Path(known_answer_dir)
    if base.is_symlink() or not base.is_dir():
        return "none", None
    report_path = base / digest / "report.json"
    if report_path.is_symlink() or not report_path.is_file():
        return "none", None
    doc = json.loads(report_path.read_text(encoding="utf-8"))
    if not isinstance(doc, dict) or str(doc.get("suite_digest") or "").strip().lower() != digest:
        return "none", None
    ok, _why = verify_report_provenance(base, doc, verify_job_run=verify_job_run, expected_run_as=expected_run_as)
    if not ok:
        return "none", None
    return label_of(doc), doc


def _read_harbor_checksum_from_run(run_dir: Path) -> str | None:
    for res_file in sorted(run_dir.glob("*/*/result.json")):
        try:
            doc = json.loads(res_file.read_text(encoding="utf-8"))
        except ValueError:
            continue
        cs = doc.get("task_checksum")
        if isinstance(cs, str) and cs.strip():
            return cs.strip()
    return None


STDERR_TAIL_MAX_BYTES = 2048


def _scrub_stderr_tail(
    stderr: str | None,
    *,
    code_dir: Path | None = None,
    max_bytes: int = STDERR_TAIL_MAX_BYTES,
) -> str:
    """Scrub credentials across the full stderr first, then keep the last `max_bytes` UTF-8 bytes.

    Redacting before slicing guarantees a secret straddling the 2 KB boundary can never leave an unredacted tail fragment.
    """
    raw = (stderr or "").strip()
    if not raw:
        return ""
    if code_dir is not None:
        code_str = str(Path(code_dir))
        if code_str not in sys.path:
            sys.path.insert(0, code_str)
    from cap_harbor.integrity import redact

    scrubbed = redact(raw)
    encoded = scrubbed.encode("utf-8", errors="replace")
    if len(encoded) > max_bytes:
        return encoded[-max_bytes:].decode("utf-8", errors="ignore")
    return scrubbed


def _default_runner(
    cmd: list[str],
    cwd: Path,
    *,
    max_stderr_bytes: int = STDERR_TAIL_MAX_BYTES,
) -> subprocess.CompletedProcess[str]:
    """Run `harbor_job.py` in-process via `benchmark_gen._default_runner` so Databricks Serverless runtime auth
    is preserved (matching O-3 `e4026613`), and return a bounded, scrubbed stderr tail (<= 2 KB)."""
    from cap_harbor import benchmark_gen as bg

    proc = bg._default_runner(cmd, cwd)
    scrubbed_err = _scrub_stderr_tail(proc.stderr, code_dir=cwd, max_bytes=max_stderr_bytes)
    return subprocess.CompletedProcess(proc.args, proc.returncode, proc.stdout, scrubbed_err)


def _case_run_id(check_id: str, idx: int, case: MutantCase) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", f"{case.task_name}-{case.kind}")[:48]
    return f"{check_id}-{idx:03d}-{slug}"


def run_known_answer_check(
    *,
    code_dir: Path,
    volume_root: Path,
    suite: str,
    check_id: str,
    trial_secret: str,
    trial_client_id: str,
    job_run_id: int | str | None = None,
    model: str = "anthropic/unused",
    image_schema: str | None = None,
    suite_digest_override: str | None = None,
    dry_run: bool = False,
    runner: Callable[[list[str], Path], subprocess.CompletedProcess[str]] | None = None,
    before_grading: Callable[[], None] | None = None,
    protected: bool = False,
) -> dict[str, Any]:
    """Execute the deterministic known-answer check across every non-canary task in `suite`."""
    from cap_harbor import benchmark_gen as bg

    parsed_job_run_id: int | None = None
    if job_run_id is not None and str(job_run_id).strip():
        raw_jid = str(job_run_id).strip()
        if not re.fullmatch(r"[1-9][0-9]*", raw_jid):
            raise ValueError(f"invalid job_run_id {job_run_id!r}")
        parsed_job_run_id = int(raw_jid)
    # Only a Job-supplied parent ID can identify a live progress stream. An ID inferred from a
    # local check name remains useful for report provenance, but never for progress.
    progress_run_id = parsed_job_run_id
    eff_check_id = check_id.strip() or (f"job-{parsed_job_run_id}" if parsed_job_run_id is not None else "")
    if not _SAFE_ID_RE.fullmatch(eff_check_id):
        raise ValueError(f"invalid check_id {eff_check_id!r}")
    check_id = eff_check_id
    if parsed_job_run_id is None:
        parsed_job_run_id = _extract_job_run_id({"check_id": check_id})
    tasks, fallback_digest = resolve_suite_tasks(code_dir, suite)
    all_cases: list[MutantCase] = []
    all_excluded: list[dict[str, Any]] = []
    for tname, tdir in tasks:
        t_cases, t_excl = generate_task_cases(tname, tdir)
        all_cases.extend(t_cases)
        all_excluded.extend(
            {"task": ex.task_name, "kind": ex.kind, "reason": ex.reason, "detail": ex.detail}
            for ex in t_excl
        )

    eff_digest = (suite_digest_override or fallback_digest).strip().lower()
    if not _HEX_RE.fullmatch(eff_digest):
        raise ValueError(f"invalid suite_digest {eff_digest!r}")

    if dry_run:
        return {
            "dry_run": True,
            "suite": suite,
            "suite_digest": eff_digest,
            "caveat": HONESTY_CAVEAT,
            "tasks": [t for t, _ in tasks],
            "planned_cases": [
                {"task": c.task_name, "kind": c.kind, "expected": c.expected, "agent": c.agent, "target_detail": c.target_detail}
                for c in all_cases
            ],
            "excluded": all_excluded,
        }

    run_cmd = runner or _default_runner
    vol = Path(volume_root)
    if vol.is_symlink():
        raise ValueError(f"symlink not allowed as volume_root: {vol}")
    if before_grading is not None:
        before_grading()  # After input validation, before any files, progress markers or graders.
    runs_root = vol / "_known_answer" / "_runs" / check_id
    runs_root.mkdir(parents=True, exist_ok=False)

    def progress(completed: int) -> None:
        # Only counts go to Studio. A finished check can also be a scoring error.
        if progress_run_id is not None:
            print(f"CAP_KNOWN_ANSWER_PROGRESS_V1 {progress_run_id} {completed} {len(all_cases)}\n", end="", flush=True)

    by_index: dict[int, dict[str, Any]] = {}
    harbor_checksums: set[str] = set()
    with tempfile.TemporaryDirectory(prefix="cap-known-answer-") as tmp:
        tmp_path = Path(tmp)

        def run_case(idx: int) -> tuple[dict[str, Any], str | None]:
            case = all_cases[idx]
            observations = bg._uses_studio_observation_pair(case.task_dir, code_dir)
            case_run_id = _case_run_id(check_id, idx, case)
            staged_dir = tmp_path / f"{idx:03d}-{case.task_name}-{case.kind}"
            shutil.copytree(case.task_dir, staged_dir, symlinks=False)
            if case.script_text is not None:
                sol_path = staged_dir / "solution" / "solve.sh"
                sol_path.write_text(case.script_text, encoding="utf-8")
                os.chmod(sol_path, 0o755)
            for rel_sh in ("tests/test.sh", "tests/verify.sh"):
                if (p := staged_dir / rel_sh).is_file():
                    os.chmod(p, 0o755)
            cmd = bg._build_scoped_harbor_cmd(
                code_dir=code_dir,
                task_dir=staged_dir,
                agent=case.agent,
                model=model,
                scoped_runs_dir=runs_root,
                run_id=case_run_id,
                trial_client_id=trial_client_id,
                image_schema=image_schema,
            )
            proc = run_cmd(cmd, code_dir)
            case_dir = runs_root / case_run_id
            err: str | None = None
            stderr_tail: str | None = None
            reward: float | None = None
            if proc.returncode != 0:
                err = f"harbor {case.agent} exited {proc.returncode}"
                tail = _scrub_stderr_tail(proc.stderr, code_dir=code_dir)
                if tail:
                    stderr_tail = tail
            elif trial_err := bg._proof_trial_error(case_dir, case.kind):
                err = trial_err
            else:
                rew_doc = bg._read_reward(case_dir)
                reward = bg._finite_proof_num(rew_doc, "reward")
                if reward is None:
                    err = "verifier produced no finite numeric reward"
                else:
                    from cap_harbor.benchmark_metrics import complete_studio_control
                    if not complete_studio_control(
                        rew_doc, require_evidence=observations, reference=case.kind == "reference",
                        protected=protected,
                    ):
                        reward = None
                        err = "incomplete Studio verifier evidence"
            checksum = _read_harbor_checksum_from_run(case_dir) if case.kind == "reference" else None
            case_entry: dict[str, Any] = {
                **({"studio_observations": True} if observations else {}),
                **({"protected_question": True} if protected else {}),
                "task": case.task_name,
                "kind": case.kind,
                "expected": case.expected,
                "agent": case.agent,
                "target_detail": case.target_detail,
                "reward": reward,
                "error": err,
                "run_id": case_run_id,
            }
            if stderr_tail:
                case_entry["stderr_tail"] = stderr_tail
            return case_entry, checksum

        # Match the existing three-way task proof. Keep at most three controls in flight so
        # a fatal runner error drains only its siblings. Report ordering remains canonical.
        workers = 3
        progress(0)
        with bg._proof_case_pool(trial_secret, workers) as pool:
            remaining = iter(range(len(all_cases)))
            pending = {}
            while len(by_index) < len(all_cases):
                while len(pending) < workers and (idx := next(remaining, None)) is not None:
                    pending[pool.submit(run_case, idx)] = idx
                done, _ = wait(pending, return_when=FIRST_COMPLETED)
                for future in done:
                    entry, checksum = future.result()
                    by_index[pending.pop(future)] = entry
                    if checksum:
                        harbor_checksums.add(checksum)
                    progress(len(by_index))
    results = [by_index[i] for i in range(len(all_cases))]

    # Prefer Harbor's own suite_digest when reference runs produced Harbor task_checksums (byte-identical to results.py).
    final_digest = (
        suite_digest_override.strip().lower()
        if suite_digest_override
        else (
            hashlib.sha256("\n".join(sorted(harbor_checksums)).encode("utf-8")).hexdigest()
            if len(harbor_checksums) == len(tasks) and harbor_checksums
            else fallback_digest
        )
    )
    summary = summarize_known_answer(results, all_excluded, suite_digest=final_digest)
    report = {
        **summary,
        "check_id": check_id,
        **({"job_run_id": parsed_job_run_id} if parsed_job_run_id is not None else {}),
        "runs_rel_dir": f"_runs/{check_id}",
        "suite": suite,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "results": results,
    }
    dest = vol / "_known_answer" / final_digest / "report.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    report["report_path"] = str(dest)
    return report


def calibration_precheck(report: dict) -> dict:
    """Summarize only the known-answer blockers used by the existing trust policy.

    An eligible result still needs independent verification and actual calibration.
    Keep the full report and every individual result inside the governed volume.
    """
    from cap_harbor.study_receipts import compute_overall_trust_status, extract_known_answer_metrics

    metrics = extract_known_answer_metrics(report)
    reference = metrics["known_answer_reference_pass"]
    nop = metrics["known_answer_nop_pass"]
    upper = metrics["known_answer_fp_upper_bound"]
    failures = int(report.get("fp") or 0)
    tested = int(report.get("known_bad") or 0)
    count = int(report.get("known_good") or 0)
    trust = compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=metrics["known_answer_job_run_id"],
        fp_upper_bound=upper, reference_pass=reference, nop_pass=nop,
        aa_verdict=None, known_bad_verdict=None,
    )
    if not tested or not count or None in (upper, reference, nop) or not report.get("fp_ci"):
        state = "unverified"
    elif trust != "fail":
        state = "eligible"
    elif reference < 1:
        state = "reference_failed"
    elif nop > 0:
        state = "empty_passed"
    else:
        state = "false_passes" if failures else "insufficient_controls"
    return {"state": state, "tested": tested, "falsePasses": failures, "upper": upper, "references": count}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Deterministic known-answer check for Harbor suite graders (Row 2).")
    p.add_argument("--code-dir", required=True)
    p.add_argument("--volume", required=True, help="harbor_runs volume root (cap-eval-only WRITE_VOLUME)")
    p.add_argument("--suite", required=True, help="Suite YAML path relative to --code-dir")
    p.add_argument("--check-id", default="", help="Optional check ID (defaults to job-<job_run_id>)")
    p.add_argument("--job-run-id", default="", help="Databricks Job run ID ({{job.run_id}}) recorded for gate provenance verification")
    p.add_argument("--trial-secret", default="")
    p.add_argument("--trial-client-id", default="")
    p.add_argument("--model", default="anthropic/unused")
    p.add_argument("--image-schema", default="")
    p.add_argument("--suite-digest", default="", help="Optional explicit harbor_trials.suite_digest override")
    p.add_argument("--dry-run", default="false", help="true|false: plan cases and exclusions without running Sandboxes")
    p.add_argument("--ontology-access", default="", help="Trial access check (tools or a lowercase SHA-256 domain digest)")
    p.add_argument("--diagnose-lookup", default="", help="Digest of an approver-scoped request for a read-only diagnostic")
    p.add_argument("--sandbox-check", default="", help="Run-scoped, approver-authorized Sandbox teardown check")
    p.add_argument("--study-pilot", default="", help="Sealed Studio pilot binding from the launch broker")
    p.add_argument("--eval-application-id", default="", help="Installed evaluation runner identity")
    p.add_argument("--environment", default="", help="Installed kit environment")
    return p


def _check_ontology_access(a: argparse.Namespace) -> None:
    from cap_harbor import ontology_access
    from harbor_job import verified_trial_client

    w = ontology_access.job_workspace(
        a.job_run_id, EXPECTED_JOB_NAME,
        parameters={"ontology_access": a.ontology_access, "suite": a.suite, "check_id": a.check_id,
                    "suite_digest": a.suite_digest, "dry_run": a.dry_run,
                    **({"study_pilot": a.study_pilot} if a.study_pilot else {})},
        trial_secret=a.trial_secret, trial_client_id=a.trial_client_id,
    )
    trial, _ = verified_trial_client(w, a)
    ontology_access.require_access(a.ontology_access, trial)


def main(argv: list[str] | None = None) -> None:
    a = build_parser().parse_args(argv)
    if a.study_pilot:
        from cap_harbor import pilot_receipt

        pilot = pilot_receipt.prepare(a, sys.argv[1:] if argv is None else argv)
    if a.sandbox_check:
        from cap_harbor.sandbox_check import check

        check(a)
        return  # No suite, model, grader, commands, or report.
    if a.diagnose_lookup:
        from cap_harbor.lookup_diagnostic import diagnose

        diagnose(a)
        return  # No trial credentials, Sandbox, grading, score write or known-answer report.
    if a.code_dir and a.code_dir not in sys.path:
        sys.path.insert(0, a.code_dir)
    dry = str(a.dry_run or "false").strip().lower() in ("1", "true", "yes")
    if not dry and (not a.trial_secret or not a.trial_client_id):
        raise ValueError("--trial-secret and --trial-client-id are required unless --dry-run=true")
    before_grading = None
    if a.study_pilot and pilot.questions:
        from cap_harbor import reader_runtime

        if a.ontology_access:
            raise ValueError("Protected questions require the registered reader check")
        before_grading = partial(reader_runtime.preflight, pilot, a)
    elif a.study_pilot and not a.ontology_access:
        from cap_harbor import study_environment

        dependencies = study_environment.requirements(pilot.plan, a.image_schema)
        if dependencies.services or dependencies.image:
            before_grading = partial(study_environment.check, pilot, a)
    if a.ontology_access:
        from cap_harbor.ontology_access import validate_scope

        validate_scope(a.ontology_access)
        if not a.suite:
            if a.dry_run != "false" or a.check_id or a.suite_digest:
                raise ValueError("Standalone Ontology access requires dry_run=false and empty check_id and suite_digest")
            _check_ontology_access(a)
            return  # Standalone. No grader, progress stream, report or eval rows.
        if not dry:
            if a.dry_run != "false":
                raise ValueError("Invalid dry_run for Ontology access")
            before_grading = partial(_check_ontology_access, a)

    report = run_known_answer_check(
        code_dir=Path(a.code_dir),
        volume_root=Path(a.volume),
        suite=a.suite,
        check_id=a.check_id,
        job_run_id=a.job_run_id or None,
        trial_secret=a.trial_secret,
        trial_client_id=a.trial_client_id,
        model=a.model,
        image_schema=a.image_schema or None,
        suite_digest_override=a.suite_digest.strip() or None,
        dry_run=dry,
        before_grading=before_grading,
        **({"protected": True} if a.study_pilot and pilot.questions else {}),
    )
    if a.study_pilot:
        pilot_receipt.record(pilot, a, report)
    cases_summary = [
        {"task": r.get("task"), "kind": r.get("kind"), "error": r.get("error")}
        for r in (report.get("results") or [])
    ]
    print(json.dumps({
        "check_id": report.get("check_id") or a.check_id,
        "job_run_id": report.get("job_run_id"),
        "suite": a.suite,
        "suite_digest": report["suite_digest"],
        "dry_run": dry,
        "label": report.get("label", "none"),
        "fp_bound": "upper",
        "known_bad": report.get("known_bad"),
        "calibration_precheck_v1": calibration_precheck(report) if not dry else None,
        "fp": report.get("fp"),
        "known_good": report.get("known_good"),
        "fn": report.get("fn"),
        "errors": report.get("errors", 0),
        "cases": cases_summary,
        "excluded_count": len(report.get("excluded") or []),
        "report_path": report.get("report_path"),
    }, sort_keys=True))


if __name__ == "__main__":
    main()
