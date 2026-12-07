"""Checks the Codex managed files the kit publishes (requirements.toml and config.toml under policies/codex/<env>/), before any machine
gets them.

Moved here from clients/install.sh, which no longer writes machine-wide files: Codex's managed files reach a machine only through MDM,
so the published copies are checked once, in CI's config-check (and the local gate), not on each developer machine.

- requirements.toml must keep the kit's invariants, exactly as the installer checked them:
  - one top-level `allowed_sandbox_modes` without `danger-full-access`;
  - one top-level `allowed_approval_policies`;
  - one top-level `allow_managed_hooks_only = true`;
  - one `[feedback]` table with one `enabled = false`.
  It is refused when empty, when any key is quoted, or when it has a multi-line string. The environment's own file is checked, or the
  standard tier's (policies/codex/standard/requirements.toml) when the environment publishes none.
- config.toml (only when published) must load in the pinned Codex: `codex mcp list` with CODEX_HOME holding just that file, from an
  empty folder.

Stdlib-only, Python 3.10+. Usage: codex_managed_files.py --repo . --rendered <render-client-files output>
[--codex-prefix <dir with codex-<version>/bin/codex>]. Exit 1 on any problem.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REQUIREMENTS_REFUSAL = (
    "invalid or missing required top-level invariants (allowed_sandbox_modes without danger-full-access, allowed_approval_policies, "
    "allow_managed_hooks_only = true) or [feedback] enabled = false"
)
_SP = r"[ \t\r\n\f\v]"


def requirements_problems(text: str, label: str = "requirements.toml") -> list[str]:
    """The installer's line-by-line invariant check of a Codex requirements.toml, unchanged in what it accepts and refuses."""
    if not text.strip():
        return [f"refusing empty Codex requirements.toml from {label}"]
    in_top, in_fb = True, False
    sb = sb_danger = ap = hk = hk_true = fb_hdr = fb_en = fb_en_false = 0
    bad = False
    for raw in text.split("\n"):
        line = raw[:-1] if raw.endswith("\r") else raw
        if '"""' in line or "'''" in line:
            bad = True
            continue
        line = re.sub(rf"^{_SP}+", "", line)
        if line.startswith("#") or line == "":
            continue
        if line.startswith(('"', "'")):
            bad = True
            continue
        if "danger-full-access" in line:
            sb_danger = 1
        if line.startswith("["):
            in_top = False
            if re.fullmatch(r"\[feedback\][ \t]*(#.*)?", line):
                fb_hdr += 1
                in_fb = True
            else:
                if line.startswith("[feedback."):
                    bad = True
                in_fb = False
            continue
        if line.startswith("feedback."):
            bad = True
        if in_top:
            if re.match(rf"allowed_sandbox_modes{_SP}*=", line):
                sb += 1
            elif re.match(rf"allowed_approval_policies{_SP}*=", line):
                ap += 1
            elif re.match(rf"allow_managed_hooks_only{_SP}*=", line):
                hk += 1
                if re.fullmatch(rf"allow_managed_hooks_only{_SP}*={_SP}*true({_SP}*(#.*)?)?", line):
                    hk_true += 1
            continue
        if in_fb and re.match(rf"enabled{_SP}*=", line):
            fb_en += 1
            if re.fullmatch(rf"enabled{_SP}*={_SP}*false({_SP}*(#.*)?)?", line):
                fb_en_false += 1
    if bad or sb != 1 or sb_danger or ap != 1 or hk != 1 or hk_true != 1 or fb_hdr != 1 or fb_en != 1 or fb_en_false != 1:
        return [f"refusing Codex requirements.toml from {label}: {REQUIREMENTS_REFUSAL}"]
    return []


def requirements_source(repo: Path, rendered: Path, env: str) -> Path:
    """The requirements.toml an MDM tool would distribute for <env>: the environment's own, else the standard tier's."""
    own = rendered / "policies" / "codex" / env / "requirements.toml"
    return own if own.is_file() else repo / "policies" / "codex" / "standard" / "requirements.toml"


def codex_error_line(stderr: str, probe_home: str = "") -> str:
    """The reason Codex gave, as the installer reported it: its 'Caused by' text (a numbered chain's first entry, or the indented lines
    joined), else its first line; warnings, source snippets, the probe folder and /tmp paths dropped; at most 300 characters."""
    def clean(s: str) -> str:
        s = re.sub(r"^[0-9]+:[ \t]*", "", s, count=1)
        s = re.sub(r"^[^ \t]*config\.toml:[0-9]+:[0-9]+:[ \t]*", "", s, count=1)
        if probe_home:
            s = s.replace(probe_home + "/", "").replace(probe_home, "")
        s = re.sub(r"/tmp/[^ \t:,;\"']+", "", s)
        return s.strip(" \t")
    first = caused = ""
    in_caused = taking = False
    for raw in stderr.split("\n"):
        line = re.sub(r"^[ \t\r\n\f\v]+", "", raw[:-1] if raw.endswith("\r") else raw)
        if line.startswith("WARNING:"):
            continue
        if line == "":
            in_caused = taking = False
            continue
        if line.startswith("Caused by:"):
            rest = re.sub(r"^Caused by:[ \t]*", "", line)
            if rest:
                caused, in_caused, taking = clean(rest), False, False
            else:
                in_caused, taking = True, False
            continue
        if in_caused:
            if re.match(r"^[0-9]+:[ \t]*", line):
                if caused == "":
                    caused, taking = clean(line), True
                else:
                    taking = in_caused = False
                continue
            if line.startswith("|") or re.match(r"^[0-9]+[ \t]*\|", line):
                taking = False
                continue
            if caused == "":
                caused, taking = clean(line), True
            elif taking:
                c = clean(line)
                if c:
                    caused = f"{caused} {c}"
            continue
        if not first:
            first = clean(line)
    return (caused or first)[:300]


def config_problems(config: Path, codex: Path | None, label: str = "config.toml") -> list[str]:
    """Whether the pinned Codex loads <config> (codex mcp list, CODEX_HOME holding only that file, from an empty folder)."""
    if codex is None or not os.access(codex, os.X_OK):
        return [f"no pinned Codex to check {label} with ({codex or 'none given'}): install it first (config-check does)"]
    try:
        out = subprocess.run([str(codex), "--version"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    except OSError as exc:
        return [f"can't run the pinned Codex ({codex}): {exc}"]
    if out.returncode != 0:
        return [f"can't run the pinned Codex ({codex}): --version exited {out.returncode}"]
    version = (re.search(r"[0-9]+\.[0-9]+\.[0-9]+", out.stdout) or [""])[0] or "unknown"
    with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as cwd:
        Path(home, "config.toml").write_bytes(config.read_bytes())
        env = {**os.environ, "CODEX_HOME": home}
        res = subprocess.run([str(codex), "mcp", "list"], cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        reason = codex_error_line(res.stderr, home) if res.returncode != 0 else ""
    if res.returncode != 0:
        return [f"{label} is rejected by Codex {version}: {reason or f'exit status {res.returncode}'}"]
    return []


def check(repo: Path, rendered: Path, codex_prefix: Path | None) -> list[str]:
    problems: list[str] = []
    envs = sorted(p.name for p in (rendered / "policies" / "codex").iterdir() if p.is_dir() and p.name != "standard") \
        if (rendered / "policies" / "codex").is_dir() else []
    if not envs:
        return [f"no rendered Codex files under {rendered}/policies/codex"]
    for env in envs:
        req = requirements_source(repo, rendered, env)
        problems += [f"{env}: {p}" for p in requirements_problems(req.read_text(encoding="utf-8"), str(req.relative_to(req.parents[3])))]
        cfg = rendered / "policies" / "codex" / env / "config.toml"
        if cfg.is_file():
            pins = repo / "config" / env / "client.json"
            version = json.loads(pins.read_text(encoding="utf-8")).get("codex") if pins.is_file() else None
            codex = codex_prefix / f"codex-{version}" / "bin" / "codex" if codex_prefix and version else None
            problems += [f"{env}: {p}" for p in config_problems(cfg, codex, f"policies/codex/{env}/config.toml")]
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check the published Codex managed files (requirements.toml invariants, config.toml loads).")
    parser.add_argument("--repo", type=Path, default=Path("."))
    parser.add_argument("--rendered", type=Path, required=True, help="render-client-files output (its policies/codex/<env>/)")
    parser.add_argument("--codex-prefix", type=Path, help="a folder with codex-<version>/bin/codex for each environment's pinned Codex")
    a = parser.parse_args(argv)
    problems = check(a.repo, a.rendered, a.codex_prefix)
    for p in problems:
        print(f"::error::{p}")
    if not problems:
        print("Codex managed files: requirements.toml keeps the kit's invariants and every published config.toml loads in the pinned Codex")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
