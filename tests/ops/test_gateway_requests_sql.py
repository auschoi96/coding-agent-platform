"""Tests for the agent_version User-Agent fallback in gateway_requests.sql.tftpl.

Verified coding_agent labels & UA tokens (unity-gateway 0.1.0+7220bac + repo evidence):
- 'claude-code' (live system.ai_gateway.usage):
  - claude: ucode/agents/claude.py:740
  - claude-code: ucode/mcp_proxy.py:75-91 + live MCP rows on harness-sandbox-test
  - claude-cli: docs/evidence/m1-exit.md:29, docs/gaps.md (gap 36, 2026-11-01)
- 'codex' (docs/evidence/m16-codex-restore.md):
  - codex: ucode/agents/codex.py:287
  - codex_exec: docs/evidence/m16-codex-restore.md:39
- 'antigravity' (live system.ai_gateway.usage):
  - antigravity: ucode/agents/antigravity.py:380 + live rows (1.5.20, 1.5.21)
"""

from __future__ import annotations

import re
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

SQL_TEMPLATE = Path(__file__).resolve().parents[2] / "infra/terraform/workspace/t0/gateway_requests.sql.tftpl"
CLAUDE = "ucode/0.1.0+0be12e9 claude/2.1.325 (macos 26.7; arm64)"


@pytest.fixture(scope="module")
def projection() -> str:
    sql = SQL_TEMPLATE.read_text(encoding="utf-8")
    versions = re.findall(
        r"(?s)(COALESCE\(\s*NULLIF\(TRIM\(session_metadata\.agent_version\),\s*''\),\s*NULLIF\(CASE\b.*?) AS agent_version,",
        sql,
    )
    assert len(versions) == 1
    return versions[0]


def test_only_supported_harnesses_have_version_extractors(projection):
    clauses = re.findall(
        r"WHEN\s+lower\(trim\(session_metadata\.coding_agent\)\)\s*(?:=\s*('[^']+')|IN\s*\(([^)]+)\))\s+"
        r"THEN\s+regexp_extract\(user_agent,\s*'(?:[^'\\]|\\.)+',\s*1\)",
        projection,
    )
    assert len(clauses) == len(re.findall(r"\bWHEN\b", projection, re.I))
    assert {label for eq, group in clauses for label in re.findall("'([^']+)'", eq or group)} == {
        "claude-code", "codex", "antigravity",
    }


def _regexp_extract(value, pattern, group):
    # SQLite leaves backslashes in strings intact. Apply the escaping of the
    # template's Databricks SQL literals before matching with Python's re.
    if value is None:
        return None
    match = re.search(pattern.replace("\\\\", "\\"), value)
    return match.group(group) if match else ""


def _check_versions(projection, rows):
    # Run the actual CASE and COALESCE over a relation. Report every mismatch
    # with its original input, including unexpected NULLs in either direction.
    with closing(sqlite3.connect(":memory:")) as db:
        db.create_function("regexp_extract", 3, _regexp_extract)
        db.execute("CREATE TABLE session_metadata(agent_version TEXT, coding_agent TEXT, user_agent TEXT, expected TEXT)")
        db.executemany("INSERT INTO session_metadata VALUES (?, ?, ?, ?)", rows)
        wrong = db.execute(
            f"SELECT * FROM (SELECT *, {projection} AS actual FROM session_metadata) WHERE actual IS NOT expected"
        ).fetchall()
    assert not wrong, wrong


def test_native_version_and_whitespace_fallback(projection):
    _check_versions(projection, [
        ("2.1.326", "claude-code", CLAUDE, "2.1.326"),
        (" 2.1.326 ", "claude-code", CLAUDE, "2.1.326"),
        ("   ", "claude-code", CLAUDE, "2.1.325"),
        ("", "  CLAUDE-CODE ", "claude/2.1.325", "2.1.325"),
    ])


def test_verified_user_agent_tokens(projection):
    _check_versions(projection, [
        (None, "claude-code", CLAUDE, "2.1.325"),
        (None, "claude-code", "ucode/0.1.0+0be12e9 claude-code/2.1.325 (macos 26.7; arm64)", "2.1.325"),
        (None, "claude-code", "claude-cli/2.1.312 (external, sdk-cli)", "2.1.312"),
        (None, "claude-code", "ucode/0.1.0+0be12e9 Claude-Code/2.1.325-rc.1+abc (macos 26.7; arm64)", "2.1.325-rc.1+abc"),
        (None, "codex", "ucode/0.1.0+0be12e9 codex/0.166.0 (macos 26.7; arm64)", "0.166.0"),
        (None, "codex", "codex_exec/0.166.0 (Ubuntu 24.4.0; x86_64)", "0.166.0"),
        (None, "antigravity", "ucode/0.1.0+0be12e9 antigravity/1.5.21 (macos 26.7; arm64)", "1.5.21"),
    ])


def test_missing_or_unrelated_metadata(projection):
    sdk = (
        "cli/1.26.0 databricks-sdk-go/0.197.0 go/1.27.4 os/darwin cmd/api_post "
        "cmd-exec-id/a8b5c5ca interactive/none aitools/claude-code_0.2.28 "
        "aitools/codex_0.2.32 aitools-agent/plugin auth/databricks-cli agent/claude-code"
    )
    _check_versions(projection, [
        (None, "claude-code", sdk, None),
        (None, None, CLAUDE, None),
        (None, None, "node", None),
        (None, "codex", CLAUDE, None),
        (None, "claude-code", None, None),
        (None, "claude-code", "", None),
        (None, "claude-code", "ucode/0.1.0+0be12e9 (macos 26.7; arm64)", None),
    ])


def test_placeholder_versions_and_invalid_token_boundaries(projection):
    _check_versions(projection, [
        (None, "claude-code", "ucode/managed claude/managed", None),
        (None, "claude-code", "ucode/0.1.0+0be12e9 claude/unknown (macos 26.7; arm64)", None),
        (None, "claude-code", "claude/2.1", None),
        (None, "claude-code", "myclaude/2.1.325", None),
        (None, "claude-code", "claude/2.1.325_bad", None),
        (None, "claude-code", "claude/2.1.325.", None),
    ])


def test_unverified_harnesses_and_aliases(projection):
    _check_versions(projection, [
        (None, "copilot", "ucode/0.1.0+7220bac copilot/0.0.412", None),
        (None, "gemini", "ucode/0.1.0+7220bac gemini/0.30.0", None),
        (None, "opencode", "ucode/0.1.0+7220bac opencode/0.15.2", None),
        (None, "kilo", "ucode/0.1.0+7220bac kilo/1.4.0", None),
        (None, "pi", "ucode/0.1.0+7220bac pi/2.0.1", None),
        (None, "cursor", "ucode/0.1.0 cursor/0.50.1", None),
        (None, "genie-code", "ucode/0.1.0 genie-code/1.0.0", None),
        (None, "codex", "codex_cli_rs/0.166.0", None),
    ])
