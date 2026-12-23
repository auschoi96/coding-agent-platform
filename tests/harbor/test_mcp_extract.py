"""Unit tests for governed MCP cassette extraction, visibility, redaction, secret-scan, and 30-day retention (Release Y Slice 3)."""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import pytest
import yaml

from cap_harbor import integrity, mcp_extract, mcp_replay, results, session_intake

import harbor_job
import gate
from conftest import REPO


def _clean_scanner(_text: str) -> list[str]:
    return []


def _row(
    *,
    requester: str = "dev@example.invalid",
    requester_type: str = "USER",
    server: str = "system.ai.genie_one_mcp",
    tool: str = "query_table",
    args: str = '{"sql": "SELECT 1"}',
    result: str | None = '{"rows": [1]}',
    match_status: str = "unique",
    response_source: str = "gateway_span",
    sensitive: bool = False,
    echo_error: bool = False,
) -> dict:
    """Exact columns emitted by `cap_traces.agent_mcp_calls` (no server-side readOnlyHint column)."""
    return {
        "requester": requester,
        "requester_type": requester_type,
        "mcp_server": server,
        "mcp_tool": tool,
        "tool_arguments": args,
        "tool_result": result,
        "match_status": match_status,
        "response_source": response_source,
        "sensitive": sensitive,
        "echo_error": echo_error,
    }


def test_extract_cassette_supports_gateway_span_echo_and_mixed_and_excludes_unlisted_and_bad_joins(tmp_path: Path) -> None:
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
        read_only_tools=["system-ai-genie_one_mcp.list_tables", "local-docs-mcp.read_doc"],
        allowed_requesters=["dev@example.invalid"],
        now=now,
        secret_scanner=_clean_scanner,
    )
    assert res.source == "mixed"
    assert res.kept_calls == 2
    assert res.servers == ("local-docs-mcp", "system-ai-genie_one_mcp")
    assert res.excluded_counts["not_in_read_only_tools"] == 2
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
    # S-A: allowed_services=None is refused (never skipped)
    with pytest.raises(ValueError, match="allowed_services is required"):
        mcp_extract.extract_cassette(
            [_row(server="system.ai.genie_one_mcp", tool="read_records")],
            tmp_path,
            allowed_services=None,  # type: ignore[arg-type]
            read_only_tools=["system-ai-genie_one_mcp.read_records"],
            allowed_requesters=["dev@example.invalid"],
            secret_scanner=_clean_scanner,
        )

    # S-I: empty allowed_requesters is refused; rows from non-allowed requesters are excluded and cassette stores no email/name
    with pytest.raises(ValueError, match="allowed_requesters is required"):
        mcp_extract.extract_cassette(
            [_row(server="system.ai.genie_one_mcp", tool="read_records")],
            tmp_path,
            allowed_services=["system.ai.genie_one_mcp"],
            read_only_tools=["system-ai-genie_one_mcp.read_records"],
            allowed_requesters=[],
            secret_scanner=_clean_scanner,
        )

    with pytest.raises(mcp_extract.CassetteGovernanceError, match="requester_not_allowed"):
        mcp_extract.extract_cassette(
            [_row(requester="other.dev@example.invalid", server="system.ai.genie_one_mcp", tool="read_records")],
            tmp_path,
            allowed_services=["system.ai.genie_one_mcp"],
            read_only_tools=["system-ai-genie_one_mcp.read_records"],
            allowed_requesters=["dev@example.invalid"],
            secret_scanner=_clean_scanner,
        )

    # Empty allowed_services refuses any gateway_span call
    with pytest.raises(mcp_extract.CassetteGovernanceError, match="allowed_services"):
        mcp_extract.extract_cassette(
            [_row(server="system.ai.genie_one_mcp", tool="read_records")],
            tmp_path,
            allowed_services=[],
            read_only_tools=["system-ai-genie_one_mcp.read_records"],
            allowed_requesters=["dev@example.invalid"],
            secret_scanner=_clean_scanner,
        )

    with pytest.raises(mcp_extract.CassetteGovernanceError, match="allowed_services"):
        mcp_extract.extract_cassette(
            [_row(server="restricted.schema.private_mcp", tool="read_records")],
            tmp_path,
            allowed_services=["system.ai.genie_one_mcp"],
            read_only_tools=["restricted-schema-private_mcp.read_records"],
            allowed_requesters=["dev@example.invalid"],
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
        read_only_tools=["system-ai-genie_one_mcp.get_customer_summary"],
        allowed_requesters=["dev@example.invalid"],
        secret_scanner=_clean_scanner,
    )
    text = res.cassette_path.read_text(encoding="utf-8")
    assert "dev@example.invalid" not in text
    assert "alice@example.invalid" not in text
    assert "bob@example.invalid" not in text
    assert "123-45-6789" not in text
    assert fake_dapi not in text
    assert "[email-redacted]" in text
    assert "[ssn-redacted]" in text
    doc = json.loads(text)
    assert doc["requester_types"] == ["USER"]
    assert "requester_allowlist_enforced" not in doc

    # Failing secret scanner MUST abort before writing any file (fail closed)
    fail_dir = tmp_path / "fail_closed"
    with pytest.raises(mcp_extract.CassetteSecretError, match="High Entropy String"):
        mcp_extract.extract_cassette(
            [_row(tool="get_summary", result="still-secret")],
            fail_dir,
            allowed_services=["system.ai.genie_one_mcp"],
            read_only_tools=["system-ai-genie_one_mcp.get_summary"],
            allowed_requesters=["dev@example.invalid"],
            secret_scanner=lambda _s: ["High Entropy String"],
        )
    assert not fail_dir.exists() or list(fail_dir.glob("*.json")) == []


def test_load_cassette_detects_tampering_and_purge_expired_cassettes_sweeps_30d(tmp_path: Path) -> None:
    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    res_old = mcp_extract.extract_cassette(
        [_row(tool="get_old", result="old-value")],
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.get_old"],
        allowed_requesters=["dev@example.invalid"],
        now=t0,
        secret_scanner=_clean_scanner,
    )
    res_fresh = mcp_extract.extract_cassette(
        [_row(tool="get_fresh", result="fresh-value")],
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.get_fresh"],
        allowed_requesters=["dev@example.invalid"],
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


@pytest.mark.parametrize("dry_run", [True, False])
def test_purge_reports_read_failure_and_keeps_valid_cassette(tmp_path: Path, dry_run: bool) -> None:
    now = datetime(2026, 12, 1, tzinfo=timezone.utc)
    fresh = mcp_extract.extract_cassette(
        [_row()], tmp_path, allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.query_table"], allowed_requesters=["dev@example.invalid"],
        now=now, secret_scanner=_clean_scanner,
    )
    expired = tmp_path / ("f" * 64 + ".json")
    expired.write_text(json.dumps({"expires_at": now.isoformat()}), encoding="utf-8")
    read_text = Path.read_text

    def fail_one_read(path, *args, **kwargs):
        if path == fresh.cassette_path:
            raise OSError("temporary volume error")
        return read_text(path, *args, **kwargs)

    with mock.patch.object(Path, "read_text", fail_one_read), pytest.raises(OSError, match="could not read 1 file"):
        mcp_extract.purge_expired_cassettes(tmp_path, now=now, dry_run=dry_run)

    assert expired.exists() == dry_run
    assert mcp_extract.load_cassette_for_task(tmp_path, fresh.cassette_sha256, now=now)[1] == "ok"


@pytest.mark.parametrize("content", [
    b"{", b"\xff", b"[]", b"{}", b'{"expires_at":"invalid"}',
    pytest.param(b"[" * 20_000, id="deep"), b'{"expires_at":"0001-01-01T00:00:00+05:00"}',
])
def test_purge_still_expires_malformed_cassettes(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / ("a" * 64 + ".json")
    path.write_bytes(content)
    assert mcp_extract.purge_expired_cassettes(tmp_path, dry_run=True) == [path.stem]
    assert path.read_bytes() == content
    assert mcp_extract.purge_expired_cassettes(tmp_path) == [path.stem]
    assert not path.exists()


def test_purge_only_sweeps_kit_named_temporary_files_at_30_days(tmp_path: Path) -> None:
    now = datetime(2026, 12, 1, tzinfo=timezone.utc)
    cutoff = (now - timedelta(days=30)).timestamp()
    owned = tmp_path / ("a" * 64 + ".json.tmp")
    others = [tmp_path / (name + ".json.tmp") for name in ("notes", "a" * 63, "C" * 64, "g" * 64, "b" * 64 + ".extra")]
    for path in [owned, *others]:
        path.write_bytes(b"partial")
        os.utime(path, (cutoff, cutoff))
    assert mcp_extract.purge_expired_cassettes(tmp_path, now=now, dry_run=True) == [owned.name]
    assert owned.exists()
    assert mcp_extract.purge_expired_cassettes(tmp_path, now=now) == [owned.name]
    assert not owned.exists()
    assert all(path.exists() for path in others)


def test_owner_declared_mcp_read_only_tools_allowlist_and_profile_validation(tmp_path: Path) -> None:
    # Advisory mutating helper still flags camelCase and extra verbs
    for name in (
        "createIssue", "deleteBranch", "postMessage", "sendMessage", "addComment", "updateRecord",
        "push_files", "fork_repository", "close_issue", "assign_issue", "upload_file",
        "import_data", "commit_changes", "execute_sql", "run_query",
    ):
        assert mcp_extract.is_mutating_tool(name), f"expected {name!r} to be flagged as mutating"

    # M-A + S-C:
    # 1. Server-sent readOnlyHint alone NEVER qualifies an unlisted tool.
    # 2. An unlisted safe-looking tool is dropped (`not_in_read_only_tools`).
    # 3. A suite-owner-listed tool overrides the denylist (e.g. `run_query` explicitly listed in profile).
    rows = [
        {**_row(tool="get_ticket"), "read_only_hint": True, "annotations": {"readOnlyHint": True}},
        _row(tool="list_tickets"),
        _row(tool="run_query"),  # Explicitly listed by suite owner -> overrides denylist!
    ]
    res = mcp_extract.extract_cassette(
        rows,
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.run_query"],
        allowed_requesters=["dev@example.invalid"],
        secret_scanner=_clean_scanner,
    )
    assert res.kept_calls == 1
    assert res.excluded_counts["not_in_read_only_tools"] == 2

    # Suite profile validation accepts valid `mcp_read_only_tools` and rejects invalid/duplicate entries (S-G)
    prof = tmp_path / "suite.profile.yaml"
    prof.write_text('mcp_read_only_tools:\n  - "system-ai-genie_one_mcp.run_query"\n', encoding="utf-8")
    loaded = gate.load_profile(prof)
    assert loaded["mcp_read_only_tools"] == ["system-ai-genie_one_mcp.run_query"]

    bad_prof = tmp_path / "bad.profile.yaml"
    bad_prof.write_text('mcp_read_only_tools:\n  - "missing_dot_tool"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="<service-slug>\\.<tool>"):
        gate.load_profile(bad_prof)

    dup_prof = tmp_path / "dup.profile.yaml"
    dup_prof.write_text(
        'mcp_read_only_tools:\n  - "system.ai.genie_one_mcp.run_query"\n  - "system-ai-genie_one_mcp.run_query"\n',
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicate"):
        gate.load_profile(dup_prof)

    # S-G: all 3 Python checks (parse_read_only_tools, changes.check_profile, draft_change) enforce the app's strict ASCII rule
    ops_root = REPO / "ops"
    if str(ops_root) not in sys.path:
        sys.path.insert(0, str(ops_root))
    from cap_kit_ops import changes
    from cap_harbor import draft_change

    assert changes.check_profile({"mcp_read_only_tools": ["system-ai-genie_one_mcp.run_query"]}) == []
    adversarial_entries = [
        "badtool",
        "svc.tool\u202e",      # U+202E bidi override
        "svc.tool\x00",        # NUL
        "svc.t\u043eol",       # Cyrillic look-alike 'о'
        "a" * 250 + ".tool123",  # > 256 chars
        "svc:a.tool",          # colon
        "svc/a.tool",          # slash
        "-svc.tool",           # leading dash on service
        "svc.-tool",           # leading dash on tool
        "svc..a.tool",         # double dot
        " svc.tool",           # leading space
    ]
    for bad in adversarial_entries:
        with pytest.raises(ValueError):
            mcp_extract.parse_read_only_tools([bad])
        assert changes.check_profile({"mcp_read_only_tools": [bad]}), f"changes.check_profile accepted {bad!r}"
        with pytest.raises(ValueError):
            draft_change._parse_edit_eval_suite_payload(
                json.dumps({"suite_name": "mcp-suite", "profile": {"mcp_read_only_tools": [bad]}})
            )
    assert any("duplicate" in p for p in changes.check_profile({
        "mcp_read_only_tools": ["system.ai.genie_one_mcp.run_query", "system-ai-genie_one_mcp.run_query"],
    }))
    with pytest.raises(ValueError, match="duplicate"):
        draft_change._parse_edit_eval_suite_payload(
            json.dumps({
                "suite_name": "mcp-suite",
                "profile": {"mcp_read_only_tools": ["system.ai.genie_one_mcp.run_query", "system-ai-genie_one_mcp.run_query"]},
            })
        )


def test_mcp_extract_cli_entry_point_reads_view_and_profile(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    import types

    prof = tmp_path / "suite.profile.yaml"
    prof.write_text('mcp_read_only_tools:\n  - "system-ai-genie_one_mcp.list_tables"\n', encoding="utf-8")
    cdir = tmp_path / "cassettes"

    fake_row = mock.MagicMock()
    fake_row.asDict.return_value = _row(tool="list_tables", result='["orders"]')
    fake_spark = mock.MagicMock()
    fake_spark.sql.return_value.collect.return_value = [fake_row]

    fake_pyspark = types.ModuleType("pyspark")
    fake_pyspark_sql = types.ModuleType("pyspark.sql")
    fake_pyspark_sql.SparkSession = mock.MagicMock()
    fake_pyspark_sql.SparkSession.builder.getOrCreate.return_value = fake_spark
    fake_pyspark.sql = fake_pyspark_sql
    monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark)
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_pyspark_sql)
    monkeypatch.setattr(mcp_extract, "scan_for_secrets_no_verify", _clean_scanner)

    rc = mcp_extract.main([
        "--view", "cat.cap_traces.agent_mcp_calls",
        "--session-id", "sess-123",
        "--profile", str(prof),
        "--allowed-services", "system.ai.genie_one_mcp",
        "--requesters", "dev@example.invalid",
        "--cassettes-dir", str(cdir),
    ])
    assert rc is None
    assert "raise SystemExit" not in Path(mcp_extract.__file__).read_text(encoding="utf-8")
    out = json.loads(capsys.readouterr().out)
    assert out["kept_calls"] == 1
    assert out["servers"] == ["system-ai-genie_one_mcp"]
    assert Path(out["cassette_path"]).is_file()


def test_purge_sweeps_stale_json_tmp_and_jobs_yml_wires_cassettes_volume_with_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    t_sweep = t0 + timedelta(days=31)
    stale_tmp = tmp_path / ("a" * 64 + ".json.tmp")
    fresh_tmp = tmp_path / ("b" * 64 + ".json.tmp")
    stale_tmp.write_text("partial", encoding="utf-8")
    fresh_tmp.write_text("partial", encoding="utf-8")
    os.utime(stale_tmp, (t0.timestamp(), t0.timestamp()))
    fresh_ts = (t_sweep - timedelta(days=5)).timestamp()
    os.utime(fresh_tmp, (fresh_ts, fresh_ts))

    purged = mcp_extract.purge_expired_cassettes(tmp_path, now=t_sweep, dry_run=False)
    assert purged == [stale_tmp.name]
    assert not stale_tmp.exists()
    assert fresh_tmp.exists()

    # jobs.yml cap_benchmark_retention pins --cassettes-volume
    cfg = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    params = cfg["resources"]["jobs"]["cap_benchmark_retention"]["tasks"][0]["python_wheel_task"]["parameters"]
    assert params[params.index("--cassettes-volume") + 1] == "/Volumes/${var.catalog}/cap_evals/mcp_cassettes"

    # Fault isolation: benchmark purge failure MUST NOT block cassette purge
    called = {"cassettes": 0}
    monkeypatch.setattr(sys, "argv", [
        "session_intake.py",
        "--volume", str(tmp_path / "bench"),
        "--table", "cat.cap_evals.benchmark_examples",
        "--cassettes-volume", str(tmp_path),
    ])

    def _boom(*_a, **_kw):
        raise RuntimeError("spark benchmark purge failed")

    def _ok_cassettes(*_a, **_kw):
        called["cassettes"] += 1
        return []

    monkeypatch.setattr(session_intake, "purge_table_expired", _boom)
    monkeypatch.setattr(mcp_extract, "purge_expired_cassettes", _ok_cassettes)
    import types

    fake_pyspark = types.ModuleType("pyspark")
    fake_pyspark_sql = types.ModuleType("pyspark.sql")
    fake_spark = mock.MagicMock()
    fake_pyspark_sql.SparkSession = mock.MagicMock()
    fake_pyspark_sql.SparkSession.builder.getOrCreate.return_value = fake_spark
    fake_pyspark.sql = fake_pyspark_sql
    monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark)
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_pyspark_sql)
    with pytest.raises(RuntimeError, match="spark benchmark purge failed"):
        session_intake.main()
    assert called["cassettes"] == 1


def test_preflight_mcp_cassettes_and_failure_category_on_day_31(tmp_path: Path) -> None:
    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    cdir = tmp_path / "cassettes"
    res = mcp_extract.extract_cassette(
        [_row(tool="get_summary")],
        cdir,
        allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.get_summary"],
        allowed_requesters=["dev@example.invalid"],
        now=t0,
        secret_scanner=_clean_scanner,
    )
    task_dir = tmp_path / "tasks" / "mcp-task"
    (task_dir / "environment").mkdir(parents=True)
    (task_dir / "task.toml").write_text(
        f'[metadata]\nmcp_cassette_sha256 = "{res.cassette_sha256}"\n',
        encoding="utf-8",
    )
    suite = tmp_path / "suite.yaml"
    suite.write_text(f"tasks:\n  - path: {task_dir.relative_to(tmp_path)}\n", encoding="utf-8")

    # Item 9 (11:18Z): refuse cassette task at launch on unsupported harness (e.g. terminus-2, oracle)
    for bad_agent in ("terminus-2", "oracle"):
        with pytest.raises(RuntimeError, match="harnesses with managed MCP config"):
            harbor_job.preflight_mcp_cassettes(tmp_path, suite="suite.yaml", cassettes_dir=cdir, agent=bad_agent)

    # S-E: missing --mcp-cassettes-dir states what is actually missing (not "older than 30 days")
    with pytest.raises(RuntimeError, match="--mcp-cassettes-dir is not set"):
        harbor_job.preflight_mcp_cassettes(tmp_path, suite="suite.yaml", cassettes_dir=None)

    # Unexpired succeeds
    ok = harbor_job.preflight_mcp_cassettes(tmp_path, suite="suite.yaml", cassettes_dir=cdir, now=t0 + timedelta(days=5))
    assert ok == [("mcp-task", res.cassette_sha256)]

    # Day 31 refuses BEFORE launch with the exact plain message
    with pytest.raises(RuntimeError, match="recorded sessions older than 30 days are deleted; record again"):
        harbor_job.preflight_mcp_cassettes(tmp_path, suite="suite.yaml", cassettes_dir=cdir, now=t0 + timedelta(days=31))

    # Runtime SandboxBuildFailedError("cassette_expired...") maps to failure_cause="cassette_expired", never infra/config
    assert results.failure_category("SandboxBuildFailedError", "cassette_expired: MCP cassette abc is missing") == "cassette_expired"
    assert results.failure_category("SandboxBuildFailedError", "Sandbox did not start") != "cassette_expired"


def test_replay_redact_matches_integrity_redact() -> None:
    fake_dapi = "".join(["dapi", "1234567890abcdef12345678"])
    samples = [
        f"token={fake_dapi}",
        "Bearer abcdefghijklmnop1234",
        "password=supersecretvalue",
    ]
    for sample in samples:
        assert mcp_replay.redact_secrets(sample) == integrity.redact(sample)
