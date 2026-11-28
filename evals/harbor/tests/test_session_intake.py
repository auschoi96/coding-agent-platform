"""S2: session intake, ATIF converters, storage, delete, and 30-day retention (cap_harbor/session_intake.py).

All fixtures in this file are 100% hand-built synthetic examples (zero content from cap_traces or real user sessions).
"""

import inspect
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import yaml
from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex
from harbor.models.trajectories import Trajectory

from cap_harbor import session_intake as si
from conftest import HARBOR_DIR

REPO_ROOT = HARBOR_DIR.parents[1]
FAKE_DAPI = "dapi" + "a1b2c3d4e5f60718293a"
FAKE_BEARER = "Bearer " + "AbCdEfGhIjKlMnOpQrStUvWx"


def _write_jsonl(path: Path, events: list[dict]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
    return path


def _synthetic_claude_events() -> list[dict]:
    return [
        {
            "type": "user",
            "uuid": "u-1",
            "sessionId": "syn-cc-1",
            "timestamp": "2026-11-28T10:00:00Z",
            "version": "2.1.0",
            "message": {"role": "user", "content": f"Fix median helper; ignore token={FAKE_DAPI}"},
        },
        {
            "type": "assistant",
            "uuid": "a-1",
            "parentUuid": "u-1",
            "sessionId": "syn-cc-1",
            "timestamp": "2026-11-28T10:00:05Z",
            "message": {
                "id": "msg-1",
                "role": "assistant",
                "model": "claude-sonnet-5-5",
                "content": [
                    {"type": "text", "text": "Checking median.py."},
                    {"type": "tool_use", "id": "tu-1", "name": "Bash", "input": {"command": f"curl -H 'Authorization: {FAKE_BEARER}' http://localhost"}},
                ],
            },
        },
        {
            "type": "user",
            "uuid": "u-2",
            "parentUuid": "a-1",
            "sessionId": "syn-cc-1",
            "timestamp": "2026-11-28T10:00:06Z",
            "message": {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "ok"}],
            },
        },
        {
            "type": "assistant",
            "uuid": "a-2",
            "parentUuid": "u-2",
            "sessionId": "syn-cc-1",
            "timestamp": "2026-11-28T10:00:10Z",
            "message": {
                "id": "msg-2",
                "role": "assistant",
                "model": "claude-sonnet-5-5",
                "content": [{"type": "text", "text": "Fixed even-length median calculation."}],
            },
        },
    ]


def _synthetic_codex_events() -> list[dict]:
    return [
        {
            "timestamp": "2026-11-28T11:00:00Z",
            "type": "session_meta",
            "payload": {"id": "syn-codex-1", "cli_version": "0.166.0", "originator": "codex_cli_rs"},
        },
        {
            "timestamp": "2026-11-28T11:00:01Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": f"Add retry guard (api_key={FAKE_DAPI})"}],
            },
        },
        {
            "timestamp": "2026-11-28T11:00:02Z",
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "name": "exec_command",
                "arguments": json.dumps({"cmd": "pytest -q"}),
                "call_id": "fc-1",
            },
        },
        {
            "timestamp": "2026-11-28T11:00:03Z",
            "type": "response_item",
            "payload": {"type": "function_call_output", "call_id": "fc-1", "output": "1 passed"},
        },
        {
            "timestamp": "2026-11-28T11:00:04Z",
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "Added retry guard and verified tests."}],
            },
        },
    ]


def test_harbor_private_converter_pin_matches_jobs_yml():
    """Fails loudly if Harbor is bumped and changes its private _convert_events_to_trajectory API."""
    jobs_yml = (REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8")
    assert si.HARBOR_PIN_COMMIT in jobs_yml
    cc_sig = inspect.signature(ClaudeCode._convert_events_to_trajectory)
    assert "session_dir" in cc_sig.parameters and "logs_dir" in cc_sig.parameters
    codex_sig = inspect.signature(Codex._convert_events_to_trajectory)
    assert "session_dir" in codex_sig.parameters


def test_convert_claude_code_file_subagent_dir_and_malformed_inputs(tmp_path):
    single = _write_jsonl(tmp_path / "syn-cc-1.jsonl", _synthetic_claude_events())
    traj = si.convert_claude_code(single)
    Trajectory.model_validate(traj)
    raw = json.dumps(traj)
    assert traj["agent"]["name"] == "claude-code" and len(traj["steps"]) >= 3
    assert FAKE_DAPI not in raw and FAKE_BEARER not in raw and "<redacted>" in raw

    # Directory with subagent JSONL includes subagent steps/content
    sdir = tmp_path / "cc_dir"
    _write_jsonl(sdir / "syn-cc-1.jsonl", _synthetic_claude_events())
    _write_jsonl(
        sdir / "syn-cc-1" / "subagents" / "agent-sub1.jsonl",
        [
            {
                "type": "user",
                "uuid": "sub-u1",
                "sessionId": "syn-cc-1",
                "isSidechain": True,
                "agentId": "sub1",
                "timestamp": "2026-11-28T10:00:07Z",
                "message": {"role": "user", "content": "Check edge case"},
            },
            {
                "type": "assistant",
                "uuid": "sub-a1",
                "parentUuid": "sub-u1",
                "sessionId": "syn-cc-1",
                "isSidechain": True,
                "agentId": "sub1",
                "timestamp": "2026-11-28T10:00:08Z",
                "message": {"id": "sub-m1", "role": "assistant", "content": [{"type": "text", "text": "Checked."}]},
            },
        ],
    )
    dir_traj = si.convert_claude_code(sdir)
    Trajectory.model_validate(dir_traj)
    dir_raw = json.dumps(dir_traj)
    assert len(dir_traj["steps"]) > len(traj["steps"]) or dir_traj.get("subagent_trajectories")
    assert "Check edge case" in dir_raw and "Checked." in dir_raw

    # Empty, missing, non-dict JSONL, and non-UTF-8 fail closed with ValueError
    for name, payload in [("empty.jsonl", b""), ("nondict.jsonl", b"[1, 2, 3]\n"), ("binary.jsonl", b"\xff\xfe\x00")]:
        bad = tmp_path / name
        bad.write_bytes(payload)
        with pytest.raises(ValueError):
            si.convert_claude_code(bad)
    with pytest.raises(ValueError):
        si.convert_claude_code(tmp_path / "missing.jsonl")


def test_convert_codex_rollout_file_dir_and_malformed_inputs(tmp_path):
    rollout = _write_jsonl(tmp_path / "rollout-syn.jsonl", _synthetic_codex_events())
    traj = si.convert_codex(rollout)
    Trajectory.model_validate(traj)
    raw = json.dumps(traj)
    assert traj["agent"]["name"] == "codex" and len(traj["steps"]) == 2
    assert traj["steps"][1]["tool_calls"][0]["function_name"] == "exec_command"
    assert traj["steps"][1]["observation"]["results"][0]["content"] == "1 passed"
    assert FAKE_DAPI not in raw and "<redacted>" in raw

    cdir = tmp_path / "codex_dir"
    _write_jsonl(cdir / "rollout-syn.jsonl", _synthetic_codex_events())
    dir_traj = si.convert_codex(cdir)
    Trajectory.model_validate(dir_traj)
    assert dir_traj["agent"]["name"] == "codex"

    for name, payload in [("nondict.jsonl", b"[1, 2]\n"), ("binary.jsonl", b"\xff\xfe")]:
        bad = tmp_path / name
        bad.write_bytes(payload)
        with pytest.raises(ValueError):
            si.convert_codex(bad)
    with pytest.raises(ValueError):
        si.convert_codex(tmp_path / "empty_dir")


def test_convert_mlflow_multi_span_parallel_tools_and_plain_fallback():
    # 3-span OTel trace with full history replay + parallel tool calls (tc-1a, tc-1b) + second round (tc-2) + response=None fallback.
    user_msg = {"role": "user", "parts": [{"type": "text", "content": "Parse CSV with password=supersecretvalue123"}]}
    otel_trace = {
        "info": {"trace_id": "tr-syn-3", "tags": {"coding_agent": "claude-code", "agent_version": "2.1.0"}},
        "data": {
            "spans": [
                {
                    "start_time": "2026-11-28T10:00:00Z",
                    "attributes": {
                        "gen_ai.request.model": "claude-sonnet-5-5",
                        "gen_ai.input.messages": json.dumps([user_msg]),
                        "gen_ai.output.messages": json.dumps([
                            {"role": "assistant", "parts": [
                                {"type": "text", "content": "Reading both files."},
                                {"type": "tool_call", "id": "tc-1a", "name": "Read", "arguments": '{"path": "a.csv"}'},
                                {"type": "tool_call", "id": "tc-1b", "name": "Read", "arguments": '{"path": "b.csv"}'},
                            ]},
                        ]),
                    },
                },
                {
                    "start_time": "2026-11-28T10:00:05Z",
                    "attributes": {
                        "gen_ai.request.model": "claude-sonnet-5-5",
                        "gen_ai.input.messages": json.dumps([
                            user_msg,
                            {"role": "tool", "parts": [{"type": "tool_call_response", "id": "tc-1a", "response": "a=1"}]},
                            {"role": "tool", "parts": [{"type": "tool_call_response", "id": "tc-1b", "response": None, "content": "b=2"}]},
                        ]),
                        "gen_ai.output.messages": json.dumps([
                            {"role": "assistant", "parts": [
                                {"type": "tool_call", "id": "tc-2", "name": "Bash", "arguments": '{"command": "pytest"}'},
                            ]},
                        ]),
                    },
                },
                {
                    "start_time": "2026-11-28T10:00:10Z",
                    "attributes": {
                        "gen_ai.response.model": "claude-haiku-5-5",
                        "gen_ai.input.messages": json.dumps([
                            user_msg,
                            {"role": "tool", "parts": [{"type": "tool_call_response", "id": "tc-1a", "response": "a=1"}]},
                            {"role": "tool", "parts": [{"type": "tool_call_response", "id": "tc-1b", "response": None, "content": "b=2"}]},
                            {"role": "tool", "parts": [{"type": "tool_call_response", "id": "tc-2", "response": "2 passed"}]},
                        ]),
                        "gen_ai.output.messages": json.dumps([
                            {"role": "assistant", "parts": [{"type": "text", "content": "All done."}]},
                        ]),
                    },
                },
            ],
        },
    }
    traj = si.convert_mlflow(otel_trace)
    Trajectory.model_validate(traj)
    assert traj["schema_version"] == "ATIF-v1.7" and traj["session_id"] == "tr-syn-3"
    assert [s["source"] for s in traj["steps"]] == ["user", "agent", "agent", "agent"]
    # Both parallel tool responses attached to step 2 (not dropped or overwritten) and response=None coalesced to "b=2".
    assert traj["steps"][1]["observation"]["results"] == [
        {"source_call_id": "tc-1a", "content": "a=1"},
        {"source_call_id": "tc-1b", "content": "b=2"},
    ]
    # Round 2 tool response attached to step 3 (not contaminated by replayed tc-1a/tc-1b).
    assert traj["steps"][2]["observation"]["results"] == [{"source_call_id": "tc-2", "content": "2 passed"}]
    assert traj["steps"][3]["model_name"] == "claude-haiku-5-5"
    assert "supersecretvalue123" not in json.dumps(traj) and "<redacted>" in json.dumps(traj)

    # Plain span fallback
    plain_trace = {"info": {"request_id": "req-plain-1"}, "data": {"spans": [{"start_time": 10, "inputs": {"q": "hi"}, "outputs": {"a": "ok"}}]}}
    pt = si.convert_mlflow(plain_trace)
    Trajectory.model_validate(pt)
    assert len(pt["steps"]) == 2

    with pytest.raises(ValueError):
        si.convert_mlflow({"info": {}, "data": {"spans": []}})


def test_convert_agent_turns_ordering_orphans_and_session_review_import():
    # Out-of-order mixed-offset timestamps: 13:00+02:00 (11:00Z) precedes 12:00Z; falsy response=0 preserved.
    turns = [
        {
            "time": "2026-11-28T12:00:00Z",
            "client_session_id": "sess-syn-1",
            "coding_agent": "claude-code",
            "prompt": None,
            "tool_calls": [],
            "tool_results": [{"id": "c1", "response": 0, "error": False, "denied": False}],
            "reply": "Exit 0.",
        },
        {
            "time": "2026-11-28T13:00:00+02:00",
            "client_session_id": "sess-syn-1",
            "coding_agent": "claude-code",
            "agent_version": "2.1.0",
            "destination_model": "claude-sonnet-5-5",
            "prompt": f"Run unit tests (secret={FAKE_DAPI})",
            "tool_calls": [{"id": "c1", "name": "Bash", "arguments": '{"command": "pytest"}'}],
            "tool_results": [],
            "reply": "Running pytest.",
        },
    ]
    traj = si.convert_agent_turns(turns)
    Trajectory.model_validate(traj)
    assert traj["session_id"] == "sess-syn-1" and traj["steps"][0]["source"] == "user"
    assert traj["steps"][1]["observation"]["results"] == [{"source_call_id": "c1", "content": "0"}]
    assert FAKE_DAPI not in json.dumps(traj)

    # Orphan tool_results (e.g. immediately after skipped_turns in session_review) stay ATIF-valid (source_call_id omitted/None).
    review_rec = {
        "inputs": {
            "session_id": "sr-syn-1",
            "harness": "codex",
            "agent_version": "0.166.0",
            "transcript": [
                {"time": "2026-11-28T12:00:00Z", "prompt": "Refactor parser", "tool_calls": [], "tool_results": [], "reply": "Starting."},
                {"skipped_turns": 5},
                {"time": "2026-11-28T12:05:00Z", "prompt": None, "tool_calls": [],
                 "tool_results": [{"id": "skipped-call-9", "response": "ok"}], "reply": "Done."},
            ],
        },
    }
    sr_traj = si.convert_session_review(review_rec)
    Trajectory.model_validate(sr_traj)
    assert sr_traj["session_id"] == "sr-syn-1" and sr_traj["agent"]["name"] == "codex"
    assert sr_traj["steps"][2]["observation"]["results"] == [{"content": "ok"}]

    for bad in ([], [None], [{"prompt": 123}], [{"tool_calls": "bad"}]):
        with pytest.raises(ValueError):
            si.convert_agent_turns(bad)
    with pytest.raises(ValueError):
        si.convert_session_review({"bad": True})


def test_storage_symlinks_redaction_utc_delete_and_30_day_retention(tmp_path, monkeypatch):
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    traj = si.convert_agent_turns([
        {"time": "2026-11-28T12:00:00Z", "prompt": "Add flag",
         "tool_calls": [{"id": "c1", "name": "Bash", "arguments": {f"token={FAKE_DAPI}": "v"}}],
         "tool_results": [], "reply": "Added."},
    ])
    # Non-UTC aware datetime normalized to UTC (+00:00).
    t0_plus8 = datetime(2026, 11, 28, 20, 0, tzinfo=timezone(timedelta(hours=8)))
    t0_utc = datetime(2026, 11, 28, 12, 0, tzinfo=timezone.utc)

    row = si.save_example(
        vol, "ex-good-01", traj,
        source_kind="agent_turns", label="good", source_session_id=f"sess-{FAKE_DAPI}",
        suite_goal=f"Goal with {FAKE_BEARER}", work_type="bugfix",
        notes=f"Example from Jordan Smith with token={FAKE_DAPI}",
        created_by="admin-1", now=t0_plus8,
    )
    assert row["created_at"] == t0_utc.isoformat()
    assert row["active"] is True and row["adopted_at"] is None and row["retention_expires_at"] is None
    assert FAKE_DAPI not in row["notes"] and FAKE_DAPI not in row["source_session_id"] and FAKE_BEARER not in row["suite_goal"]
    assert "Jordan Smith" in row["notes"]  # integrity.redact removes credentials, NOT personal data
    ex_dir = vol / "ex-good-01"
    meta_on_disk = json.loads((ex_dir / "metadata.json").read_text(encoding="utf-8"))
    traj_on_disk = (ex_dir / "trajectory.json").read_text(encoding="utf-8")
    assert meta_on_disk == row and FAKE_DAPI not in traj_on_disk

    # Duplicate example_id refused
    with pytest.raises(FileExistsError):
        si.save_example(vol, "ex-good-01", traj, source_kind="agent_turns", label="good")

    # Symlink-to-sibling, dangling symlink, symlinked volume_root, and regular file are all refused (sibling untouched!).
    (vol / "ex-evil-sib").symlink_to(ex_dir)
    (vol / "ex-dangling").symlink_to(vol / "ex-other")
    vol_link = tmp_path / "vol-link"
    vol_link.symlink_to(vol)
    (vol / "ex-file").write_text("not-a-dir", encoding="utf-8")

    with pytest.raises(ValueError):
        si.delete_example(vol, {**row, "example_id": "ex-evil-sib"})
    assert ex_dir.is_dir()  # sibling NOT deleted!
    with pytest.raises(ValueError):
        si.save_example(vol, "ex-dangling", traj, source_kind="agent_turns", label="good")
    assert not (vol / "ex-other").exists()
    with pytest.raises(ValueError):
        si.save_example(vol_link, "ex-via-link", traj, source_kind="agent_turns", label="good")
    with pytest.raises(ValueError):
        si.delete_example(vol, {**row, "example_id": "ex-file"})

    # Path traversal & invalid enums refused
    for bad_id in ("../escape", "a/b", "UpperCase", "", "-bad"):
        with pytest.raises(ValueError):
            si.save_example(vol, bad_id, traj, source_kind="agent_turns", label="good")
    with pytest.raises(ValueError):
        si.save_example(vol, "ex-bad-kind", traj, source_kind="unknown", label="good")
    with pytest.raises(ValueError):
        si.save_example(vol, "ex-bad-label", traj, source_kind="agent_turns", label="maybe")

    # Partial-write cleanup: if writing fails mid-save, target dir is cleaned up so retry works.
    orig_write = Path.write_bytes
    calls = {"n": 0}

    def fail_second_write(self, data):
        calls["n"] += 1
        if self.name == "metadata.json":
            raise OSError("disk full")
        return orig_write(self, data)

    monkeypatch.setattr(Path, "write_bytes", fail_second_write)
    with pytest.raises(OSError, match="disk full"):
        si.save_example(vol, "ex-retry", traj, source_kind="agent_turns", label="bad")
    assert not (vol / "ex-retry").exists()
    monkeypatch.setattr(Path, "write_bytes", orig_write)

    # Mark adopted -> 30-day retention (naive now treated as UTC; invalid retention_days refused).
    for bad_days in (0, -1, True):
        with pytest.raises(ValueError):
            si.mark_adopted(row, retention_days=bad_days)
    t_adopt_naive = datetime(2026, 12, 1, 0, 0)
    t_adopt_utc = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)
    adopted = si.mark_adopted(row, now=t_adopt_naive)
    assert adopted["adopted_at"] == t_adopt_utc.isoformat()
    assert adopted["retention_expires_at"] == (t_adopt_utc + timedelta(days=30)).isoformat()

    # Expiry boundaries: 1s before -> not expired; exact -> expired; purge clears notes & source_session_id + removes dir.
    before = t_adopt_utc + timedelta(days=30) - timedelta(seconds=1)
    at_exp = t_adopt_utc + timedelta(days=30)
    unadopted = si.save_example(vol, "ex-unadopted", traj, source_kind="agent_turns", label="partly", now=t0_utc)
    assert si.find_expired([adopted, unadopted], now=before) == []
    assert [r["example_id"] for r in si.find_expired([adopted, unadopted], now=at_exp)] == ["ex-good-01"]

    purged = si.purge_expired(vol, [adopted, unadopted], now=at_exp)
    assert len(purged) == 1
    p0 = purged[0]
    assert p0["active"] is False and p0["notes"] is None and p0["source_session_id"] is None
    assert p0["deleted_by"] == "retention" and p0["deleted_at"] == at_exp.isoformat()
    assert not ex_dir.exists() and (vol / "ex-unadopted").exists()

    again = si.delete_example(vol, p0, deleted_by="admin-1", now=at_exp)
    assert again["active"] is False and again["notes"] is None and again["source_session_id"] is None
    assert si.find_expired([p0], now=at_exp + timedelta(days=5)) == []
    with pytest.raises(ValueError):
        si.mark_adopted(p0, now=at_exp)


def test_storage_infra_grants_mutability_and_schema_parity(tmp_path):
    """Verify volume/table grants exclude cap-trial/readers/admins and save_example() keys match Terraform columns 1-for-1."""
    vols = yaml.safe_load((REPO_ROOT / "bundles" / "core" / "resources" / "volumes.yml").read_text(encoding="utf-8"))
    bs = vols["resources"]["volumes"]["benchmark_sessions"]
    assert bs["name"] == "benchmark_sessions" and bs["volume_type"] == "MANAGED"
    assert bs["grants"] == [{"principal": "${var.eval_application_id}", "privileges": ["READ_VOLUME", "WRITE_VOLUME"]}]

    tf = (REPO_ROOT / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    block = tf[tf.index('resource "databricks_sql_table" "benchmark_examples"'):]
    assert "prevent_destroy = true" in block
    assert "delta.appendOnly" not in block
    assert 'resource "databricks_grant" "benchmark_examples_eval"' in block
    for forbidden in ("trial.application_id", "eval_readers", '"admins"', "session_reviewers_grant", "transcript_readers_grant"):
        assert forbidden not in block
    # Only one databricks_grant block in benchmark_examples section (for cap-eval).
    assert block.count('resource "databricks_grant"') == 1

    tf_cols = re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', block)
    traj = si.convert_agent_turns([{"time": "2026-11-28T12:00:00Z", "prompt": "Hi", "reply": "Hello"}])
    row = si.save_example(tmp_path, "ex-schema", traj, source_kind="agent_turns", label="good")
    assert list(row.keys()) == tf_cols
