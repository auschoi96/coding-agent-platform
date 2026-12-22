"""Offline round diagnostics on synthetic Harbor results and Codex events."""

import builtins
import io
import json
import os
from pathlib import Path

import pytest

from cap_harbor import lookup_diagnostic
from test_native_study import ONTOLOGY, parse
from test_ontology_lookup import CODEX_HEADER, HITS, INFO, SID, _codex, _save, _write
from test_results_rows import result, write

TASK = "sample/private-case"
CHECKSUM = "a" * 64
TARGETS = {TASK: CHECKSUM}


@pytest.fixture
def retained(tmp_path, monkeypatch, capsys, caplog):
    _, arm = parse(ONTOLOGY)
    root = tmp_path / arm.run_id
    trial = root / "round-01" / "private-trial__1"
    task = result(trial.name, TASK, CHECKSUM, reward=0)
    task.config.environment.kwargs = {
        **arm.native_settings(), "trial_arm": arm.name, "trial_run_id": arm.run_id,
    }
    write(trial, task)
    (trial / "runtime-evidence.json").write_text(json.dumps({
        "arm": arm.name, "trial": trial.name, "mcp_servers": list(arm.mcp_servers),
        "mcp_tools": arm.mcp_tools, "tools_list_verified": True,
    }))

    def inspect(targets=TARGETS, *, control=False):
        unused = trial / "agent/sessions/2026/12/21/rollout-2026-12-21T09-00-00-private-unrelated.jsonl"
        unused.write_text('{"note":"private-unused"}\n')
        before = {p: p.lstat().st_mtime_ns for p in root.rglob("*")}
        opened = set()
        # Path.open uses io.open. The bounded transcript reader uses os.open.
        with monkeypatch.context() as patch:
            for module in (builtins, io, os):
                def record(path, *args, original=module.open, **kwargs):
                    if isinstance(path, (str, Path)):
                        opened.add(Path(path))
                    return original(path, *args, **kwargs)
                patch.setattr(module, "open", record)
            counts = lookup_diagnostic.inspect_round(root, arm, targets)
        assert trial / "result.json" in opened and unused not in opened
        if control:
            assert not any(p.is_relative_to(trial / "agent") for p in opened)
        assert {p: p.lstat().st_mtime_ns for p in root.rglob("*")} == before
        assert isinstance(counts, dict) and all(isinstance(k, str) and type(n) is int and n > 0 for k, n in counts.items())
        output, errors = capsys.readouterr()
        exposed = json.dumps(counts) + output + errors + caplog.text
        for marker in ("private", arm.name, arm.run_id, str(task.id), CHECKSUM, SID, "call_1", "Synthetic", "pages/sample"):
            assert marker not in exposed
        return counts

    return trial, inspect


@pytest.mark.parametrize("name,data,key", [
    ("ontology_search", HITS, "search_calls"),
    ("ontology_get_asset_info", INFO, "asset_calls"),
])
def test_native_framed_reply_verifies_even_on_a_zero_reward(retained, name, data, key):
    trial, inspect = retained
    _codex(trial, name, output=CODEX_HEADER + json.dumps(data), namespace="mcp__system_ai_genie_one_mcp")
    counts = inspect()
    assert counts["trials"] == counts["eligible"] == counts["verified"] == counts[key] == 1
    assert "controls" not in counts
    assert counts.keys() & {"search_calls", "asset_calls"} == {key}


@pytest.mark.parametrize("targets,reason", [
    ({"other": CHECKSUM}, "controls"),
    ({TASK: "b" * 64}, "wrong_task_checksum"),
])
def test_unmatched_trial_skips_all_transcript_reads(retained, targets, reason):
    trial, inspect = retained
    _codex(trial, output=CODEX_HEADER + json.dumps(HITS))
    assert inspect(targets, control=True) == {"trials": 1, reason: 1}
    (trial / "runtime-evidence.json").unlink()
    assert inspect(targets, control=True) == {"trials": 1, "unreadable_setup": 1}


@pytest.mark.parametrize("change", [
    "missing_receipt", "bad_receipt", "bad_result", "missing_native", "bad_trajectory",
    "different_session", "copied", "empty_search", "incomplete_grading",
])
def test_missing_or_inconsistent_evidence_never_verifies(retained, change):
    trial, inspect = retained
    data = {**HITS, "pages": []} if change == "empty_search" else HITS
    doc, path, events = _codex(trial, output=CODEX_HEADER + json.dumps(data))
    if change == "missing_receipt":
        (trial / "runtime-evidence.json").unlink()
    elif change == "bad_receipt":
        (trial / "runtime-evidence.json").write_text('{"arm":"private-other"}')
    elif change == "bad_result":
        (trial / "result.json").write_text('{"private-result":')
    elif change == "missing_native":
        path.unlink()
    elif change == "bad_trajectory":
        (trial / "agent/trajectory.json").write_text('{"private-trajectory":')
    elif change == "different_session":
        events[0]["payload"]["id"] = "private-different"
        _write(path, events)
    elif change == "copied":
        doc["steps"][-1]["is_copied_context"] = True
        _save(trial, doc)
    elif change == "incomplete_grading":
        saved = json.loads((trial / "result.json").read_text())
        saved["verifier_result"]["rewards"]["studio_incomplete"] = 1
        (trial / "result.json").write_text(json.dumps(saved))
    assert "verified" not in inspect()
