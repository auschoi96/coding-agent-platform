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
from pathlib import Path

import pytest

SQL_TEMPLATE = (
    Path(__file__).resolve().parents[2]
    / "infra"
    / "terraform"
    / "workspace"
    / "t0"
    / "gateway_requests.sql.tftpl"
)

_WHEN_EQ_RE = re.compile(
    r"WHEN\s+lower\(trim\(session_metadata\.coding_agent\)\)\s*=\s*'([^']+)'\s+"
    r"THEN\s+regexp_extract\(user_agent,\s*'((?:[^'\\]|\\.)+)',\s*1\)",
    re.MULTILINE,
)

_WHEN_IN_RE = re.compile(
    r"WHEN\s+lower\(trim\(session_metadata\.coding_agent\)\)\s+IN\s*\(([^)]+)\)\s+"
    r"THEN\s+regexp_extract\(user_agent,\s*'((?:[^'\\]|\\.)+)',\s*1\)",
    re.MULTILINE,
)


def _load_sql_template() -> str:
    return SQL_TEMPLATE.read_text(encoding="utf-8")


def _parse_case_branches(sql: str) -> list[tuple[frozenset[str], re.Pattern[str]]]:
    branches: list[tuple[frozenset[str], re.Pattern[str]]] = []
    for match in _WHEN_EQ_RE.finditer(sql):
        agent = match.group(1)
        pattern = match.group(2).replace("\\\\", "\\")
        branches.append((frozenset({agent}), re.compile(pattern)))
    for match in _WHEN_IN_RE.finditer(sql):
        agents = frozenset(re.findall(r"'([^']+)'", match.group(1)))
        pattern = match.group(2).replace("\\\\", "\\")
        branches.append((agents, re.compile(pattern)))
    return branches


def _eval_agent_version(
    sql: str,
    *,
    native_agent_version: str | None,
    coding_agent: str | None,
    user_agent: str | None,
) -> str | None:
    if native_agent_version is not None:
        trimmed = native_agent_version.strip()
        if trimmed:
            return trimmed

    if coding_agent is None or user_agent is None:
        return None

    normalized_agent = coding_agent.strip().lower()
    for agents, regex in _parse_case_branches(sql):
        if normalized_agent in agents:
            m = regex.search(user_agent)
            if m is None:
                return None
            extracted = m.group(1)
            return extracted if extracted != "" else None
    return None


def test_coalesce_structure_and_branches_present() -> None:
    sql = _load_sql_template()
    assert re.search(
        r"COALESCE\(\s*NULLIF\(TRIM\(session_metadata\.agent_version\),\s*''\),\s*NULLIF\(CASE",
        sql,
        re.DOTALL,
    )
    assert ") AS agent_version," in sql
    branches = _parse_case_branches(sql)
    covered_agents = set().union(*(agents for agents, _ in branches))
    assert covered_agents == {
        "claude-code",
        "codex",
        "antigravity",
    }


@pytest.mark.parametrize(
    ("native_agent_version", "coding_agent", "user_agent", "expected"),
    [
        # Claude Code verified tokens: claude, claude-code, claude-cli
        (
            None,
            "claude-code",
            "ucode/0.1.0+0be12e9 claude/2.1.325 (macos 26.7; arm64)",
            "2.1.325",
        ),
        (
            None,
            "claude-code",
            "ucode/0.1.0+0be12e9 claude-code/2.1.325 (macos 26.7; arm64)",
            "2.1.325",
        ),
        (
            None,
            "claude-code",
            "claude-cli/2.1.312 (external, sdk-cli)",
            "2.1.312",
        ),
        (
            None,
            "claude-code",
            "ucode/0.1.0+0be12e9 Claude-Code/2.1.325-rc.1+abc (macos 26.7; arm64)",
            "2.1.325-rc.1+abc",
        ),
        # Codex verified tokens: codex, codex_exec
        (
            None,
            "codex",
            "ucode/0.1.0+0be12e9 codex/0.166.0 (macos 26.7; arm64)",
            "0.166.0",
        ),
        (
            None,
            "codex",
            "codex_exec/0.166.0 (Ubuntu 24.4.0; x86_64)",
            "0.166.0",
        ),
        # Antigravity verified token: antigravity
        (
            None,
            "antigravity",
            "ucode/0.1.0+0be12e9 antigravity/1.5.21 (macos 26.7; arm64)",
            "1.5.21",
        ),
        # Native precedence and whitespace-only fallback
        (
            "2.1.326",
            "claude-code",
            "ucode/0.1.0+0be12e9 claude/2.1.325 (macos 26.7; arm64)",
            "2.1.326",
        ),
        (
            "   ",
            "claude-code",
            "ucode/0.1.0+0be12e9 claude/2.1.325 (macos 26.7; arm64)",
            "2.1.325",
        ),
        (
            "",
            "  CLAUDE-CODE ",
            "claude/2.1.325",
            "2.1.325",
        ),
    ],
)
def test_positive_cases(
    native_agent_version: str | None,
    coding_agent: str | None,
    user_agent: str | None,
    expected: str,
) -> None:
    sql = _load_sql_template()
    assert (
        _eval_agent_version(
            sql,
            native_agent_version=native_agent_version,
            coding_agent=coding_agent,
            user_agent=user_agent,
        )
        == expected
    )


@pytest.mark.parametrize(
    ("native_agent_version", "coding_agent", "user_agent"),
    [
        # databricks-sdk-go / aitools
        (
            None,
            "claude-code",
            "cli/1.26.0 databricks-sdk-go/0.197.0 go/1.27.4 os/darwin cmd/api_post "
            "cmd-exec-id/a8b5c5ca interactive/none aitools/claude-code_0.2.28 "
            "aitools/codex_0.2.32 aitools-agent/plugin auth/databricks-cli agent/claude-code",
        ),
        # NULL coding_agent
        (
            None,
            None,
            "ucode/0.1.0+0be12e9 claude/2.1.325 (macos 26.7; arm64)",
        ),
        (
            None,
            None,
            "node",
        ),
        # Cross-harness mismatch
        (
            None,
            "codex",
            "ucode/0.1.0+0be12e9 claude/2.1.325 (macos 26.7; arm64)",
        ),
        # Placeholders
        (
            None,
            "claude-code",
            "ucode/managed claude/managed",
        ),
        (
            None,
            "claude-code",
            "ucode/0.1.0+0be12e9 claude/unknown (macos 26.7; arm64)",
        ),
        # ucode wrapper version only
        (
            None,
            "claude-code",
            "ucode/0.1.0+0be12e9 (macos 26.7; arm64)",
        ),
        # 2-part semver rejected
        (
            None,
            "claude-code",
            "claude/2.1",
        ),
        # Token boundary checks (left & right)
        (
            None,
            "claude-code",
            "myclaude/2.1.325",
        ),
        (
            None,
            "claude-code",
            "claude/2.1.325_bad",
        ),
        (
            None,
            "claude-code",
            "claude/2.1.325.",
        ),
        # Missing user_agent
        (
            None,
            "claude-code",
            None,
        ),
        (
            None,
            "claude-code",
            "",
        ),
        # Uncited / omitted coding_agent labels and unverified aliases must return None
        (
            None,
            "copilot",
            "ucode/0.1.0+7220bac copilot/0.0.412",
        ),
        (
            None,
            "gemini",
            "ucode/0.1.0+7220bac gemini/0.30.0",
        ),
        (
            None,
            "opencode",
            "ucode/0.1.0+7220bac opencode/0.15.2",
        ),
        (
            None,
            "kilo",
            "ucode/0.1.0+7220bac kilo/1.4.0",
        ),
        (
            None,
            "pi",
            "ucode/0.1.0+7220bac pi/2.0.1",
        ),
        (
            None,
            "cursor",
            "ucode/0.1.0 cursor/0.50.1",
        ),
        (
            None,
            "genie-code",
            "ucode/0.1.0 genie-code/1.0.0",
        ),
        (
            None,
            "codex",
            "codex_cli_rs/0.166.0",
        ),
    ],
)
def test_negative_must_never_infer(
    native_agent_version: str | None,
    coding_agent: str | None,
    user_agent: str | None,
) -> None:
    sql = _load_sql_template()
    assert (
        _eval_agent_version(
            sql,
            native_agent_version=native_agent_version,
            coding_agent=coding_agent,
            user_agent=user_agent,
        )
        is None
    )
