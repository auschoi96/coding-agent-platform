"""Unit tests for governed MCP cassette extraction, visibility, redaction, secret-scan, and 30-day retention (Release Y Slice 3)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from cap_harbor import mcp_extract


def _clean_scanner(_text: str) -> list[str]:
    return []


def _row(
    *,
    server: str = "system.ai.genie_one_mcp",
    tool: str = "query_table",
    args: str = '{"sql": "SELECT 1"}',
    result: str | None = '{"rows": [1]}',
    match_status: str = "unique",
    response_source: str = "gateway_span",
    sensitive: bool = False,
    echo_error: bool = False,
) -> dict:
    return {
        "mcp_server": server,
        "mcp_tool": tool,
        "tool_arguments": args,
        "tool_result": result,
        "match_status": match_status,
        "response_source": response_source,
        "sensitive": sensitive,
        "echo_error": echo_error,
    }


def test_extract_cassette_supports_gateway_span_echo_and_mixed_and_excludes_writes_and_bad_joins(tmp_path: Path) -> None:
    now = datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc)
    rows = [
        _row(server="system.ai.genie_one_mcp", tool="list_tables", response_source="gateway_span", match_status="unique"),
        _row(server="local-docs-mcp", tool="read_doc", response_source="echo", match_status="echo_only"),
        # Excluded rows:
        _row(tool="delete_table", response_source="gateway_span", match_status="unique"),
        _row(tool="update_record", response_source="echo", match_status="echo_only"),
        _row(tool="get_secret", sensitive=True),
        _row(tool="query_table", match_status="ambiguous"),
        _row(tool="query_table", match_status="truncated", response_source="none", result=None),
        _row(tool="query_table", match_status="no_result", response_source="none", result=None),
    ]
    res = mcp_extract.extract_cassette(
        rows,
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        now=now,
        secret_scanner=_clean_scanner,
    )
    assert res.source == "mixed"
    assert res.kept_calls == 2
    assert res.servers == ("local-docs-mcp", "system.ai.genie_one_mcp")
    assert res.excluded_counts["mutating_tool"] == 2
    assert res.excluded_counts["sensitive"] == 1
    assert res.excluded_counts["ambiguous"] == 1
    assert res.excluded_counts["truncated"] == 1
    assert res.excluded_counts["no_result"] == 1
    assert res.cassette_path == tmp_path / f"{res.cassette_sha256}.json"
    assert res.cassette_path.is_file()

    # Load back succeeds before 30d expiry and fails closed after expiry
    doc, status = mcp_extract.load_cassette_for_task(tmp_path, res.cassette_sha256, now=now + timedelta(days=29))
    assert status == "ok" and doc is not None and len(doc["recordings"]) == 2
    expired_doc, expired_status = mcp_extract.load_cassette_for_task(
        tmp_path, res.cassette_sha256, now=now + timedelta(days=30, seconds=1)
    )
    assert expired_doc is None and expired_status == "cassette_expired"


def test_extract_cassette_enforces_suite_owner_visibility_for_gateway_services(tmp_path: Path) -> None:
    with pytest.raises(mcp_extract.CassetteGovernanceError, match="allowed_services"):
        mcp_extract.extract_cassette(
            [_row(server="restricted.schema.private_mcp", tool="read_records")],
            tmp_path,
            allowed_services=["system.ai.genie_one_mcp"],
            secret_scanner=_clean_scanner,
        )
    assert list(tmp_path.glob("*.json")) == []


def test_extract_cassette_redacts_pii_and_tokens_and_fails_closed_on_secret_scan(tmp_path: Path) -> None:
    fake_dapi = "".join(["dapi", "1234567890abcdef12345678"])
    res = mcp_extract.extract_cassette(
        [
            _row(
                tool="get_customer_summary",
                args=json.dumps({"owner": "alice@example.invalid"}),
                result=f"Contact bob@example.invalid SSN 123-45-6789 token={fake_dapi}",
            )
        ],
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        secret_scanner=_clean_scanner,
    )
    text = res.cassette_path.read_text(encoding="utf-8")
    assert "alice@example.invalid" not in text
    assert "bob@example.invalid" not in text
    assert "123-45-6789" not in text
    assert fake_dapi not in text
    assert "[email-redacted]" in text
    assert "[ssn-redacted]" in text

    # Failing secret scanner MUST abort before writing any file (fail closed)
    fail_dir = tmp_path / "fail_closed"
    with pytest.raises(mcp_extract.CassetteSecretError, match="High Entropy String"):
        mcp_extract.extract_cassette(
            [_row(tool="get_summary", result="still-secret")],
            fail_dir,
            allowed_services=["system.ai.genie_one_mcp"],
            secret_scanner=lambda _s: ["High Entropy String"],
        )
    assert not fail_dir.exists() or list(fail_dir.glob("*.json")) == []


def test_load_cassette_detects_tampering_and_purge_expired_cassettes_sweeps_30d(tmp_path: Path) -> None:
    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    res_old = mcp_extract.extract_cassette(
        [_row(tool="get_old", result="old-value")],
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        now=t0,
        secret_scanner=_clean_scanner,
    )
    res_fresh = mcp_extract.extract_cassette(
        [_row(tool="get_fresh", result="fresh-value")],
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        now=t0 + timedelta(days=20),
        secret_scanner=_clean_scanner,
    )
    # Dry-run finds expired cassette without deleting
    t_sweep = t0 + timedelta(days=31)
    dry = mcp_extract.purge_expired_cassettes(tmp_path, now=t_sweep, dry_run=True)
    assert dry == [res_old.cassette_sha256]
    assert res_old.cassette_path.exists()

    # Live sweep deletes only expired cassette
    purged = mcp_extract.purge_expired_cassettes(tmp_path, now=t_sweep, dry_run=False)
    assert purged == [res_old.cassette_sha256]
    assert not res_old.cassette_path.exists()
    assert res_fresh.cassette_path.exists()

    # Tampering with fresh cassette triggers integrity mismatch
    res_fresh.cassette_path.write_text('{"tampered": true}\n', encoding="utf-8")
    with pytest.raises(ValueError, match="cassette integrity mismatch"):
        mcp_extract.load_cassette_for_task(tmp_path, res_fresh.cassette_sha256, now=t_sweep)
