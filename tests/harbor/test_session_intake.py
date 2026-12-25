"""S2: session intake, ATIF converters, storage, delete, and 30-day retention (cap_harbor/session_intake.py).

All fixtures in this file are 100% hand-built synthetic examples (zero content from cap_traces or real user sessions).
"""

import hashlib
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
                            {"role": "tool", "parts": [{"type": "tool_call_response", "id": "tc-2",
                             "response": {"status": "2 passed", "access_token": "synthetic-private-field"}}]},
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
    results = traj["steps"][2]["observation"]["results"]
    assert len(results) == 1 and results[0]["source_call_id"] == "tc-2"
    assert json.loads(results[0]["content"]) == {"status": "2 passed", "access_token": "<redacted>"}
    assert traj["steps"][3]["model_name"] == "claude-haiku-5-5"
    assert "supersecretvalue123" not in json.dumps(traj) and "<redacted>" in json.dumps(traj)

    # Plain span fallback
    plain_trace = {"info": {"request_id": "req-plain-1"}, "data": {"spans": [{"start_time": 10, "inputs": {"q": "hi"}, "outputs": {"a": "ok"}}]}}
    pt = si.convert_mlflow(plain_trace)
    Trajectory.model_validate(pt)
    assert len(pt["steps"]) == 2

    with pytest.raises(ValueError):
        si.convert_mlflow({"info": {}, "data": {"spans": []}})


@pytest.mark.parametrize("use_messages", [False, True])
def test_mlflow_nested_conversation_has_one_exchange_and_keeps_child_model(use_messages):
    # Both spans carry the prompt and reply in docs/evidence/m5-client-tracing.md.
    prompt, reply = "Check empty CSV", f"Handled {FAKE_BEARER}"
    io = {"mlflow.spanInputs": json.dumps(prompt), "mlflow.spanOutputs": json.dumps(reply)}
    parent = {
        "name": "claude_code_conversation", "span_id": "root", "start_time_unix_nano": "10",
        "attributes": {"mlflow.spanType": json.dumps("AGENT"), **io},
    }
    child = {
        "name": "llm", "span_id": "model", "parent_span_id": "root", "start_time_unix_nano": "20",
        "attributes": {"mlflow.llm.model": json.dumps("synthetic-model"), **io},
    }
    if use_messages:
        child["attributes"] = {
            "gen_ai.response.model": "synthetic-model",
            "gen_ai.input.messages": [{"role": "user", "content": prompt}],
            "gen_ai.output.messages": [{"role": "assistant", "content": reply}],
        }
    traj = si.convert_mlflow({"data": {"spans": [child, parent]}})
    Trajectory.model_validate(traj)
    assert traj["steps"] == [
        {"step_id": 1, "source": "user", "message": prompt},
        {"step_id": 2, "source": "agent", "model_name": "synthetic-model", "message": "Handled <redacted>"},
    ]


@pytest.mark.parametrize("middle,leaf,answers", [
    (None, "Found five rows", ["Found five rows"]),
    ("5", "5", ["5", "Found five rows"]),
    ("Intermediate", "5", ["5", "Intermediate", "Found five rows"]),
])
def test_mlflow_nested_nonempty_wrappers_preserve_one_exchange_and_final_reply(tmp_path, middle, leaf, answers):
    def span(kind, sid, parent, start, end, reply):
        attrs = {"mlflow.spanType": json.dumps(kind), "mlflow.spanInputs": json.dumps("Count rows")}
        if reply is not None:
            attrs["mlflow.spanOutputs"] = json.dumps(reply)
        return {
            "span_id": sid, "parent_span_id": parent, "start_time_unix_nano": start,
            "end_time_unix_nano": end, "attributes": attrs,
        }

    spans = [
        span("CHAIN", "b", "a", 20, 50, middle),
        span("LLM", "c", "b", 30, 40, leaf),
        span("AGENT", "a", None, 10, 60, "Found five rows"),
    ]
    traj = si.convert_mlflow({"data": {"spans": spans}})
    si.save_example(tmp_path, example_id="nested", trajectory=traj, source_kind="mlflow", label="good", created_by="reader")
    stored = json.loads((tmp_path / "nested/trajectory.json").read_text())
    assert [(s["source"], s["message"]) for s in stored["steps"]] == [
        ("user", "Count rows"), *(("agent", value) for value in answers)
    ]


def test_mlflow_deep_wrappers_preserve_repeats_and_reject_ambiguous_ancestry():
    spans = [
        {"span_id": str(i), "parent_span_id": str(i - 1), "inputs": "Count", "outputs": "Five"}
        for i in range(1500)
    ]
    spans.append({"span_id": "other", "parent_span_id": "1498", "inputs": "Count", "outputs": "Five"})
    result = si.convert_mlflow({"spans": list(reversed(spans))})
    assert [s["message"] for s in result["steps"]] == ["Count", "Five", "Count", "Five"]
    with pytest.raises(ValueError, match="duplicate span"):
        si.convert_mlflow({"spans": [spans[0], spans[0]]})
    with pytest.raises(ValueError, match="cycle"):
        si.convert_mlflow({"spans": [dict(spans[0], parent_span_id="1"), spans[1]]})


def test_mlflow_plain_wrapper_keeps_richer_descendant_tool_evidence_once():
    text = "Reading both files."
    prompt = "Check empty CSV"
    spans = [
        {"span_id": "root", "span_type": "AGENT", "inputs": prompt, "outputs": text},
        {"span_id": "model", "parent_id": "root", "span_type": "LLM", "attributes": {
            "gen_ai.input.messages": [{"role": "user", "content": prompt}],
            "gen_ai.output.messages": [{"role": "assistant", "parts": [
                {"type": "text", "content": text},
                {"type": "tool_call", "id": "c1", "name": "Read", "arguments": {"path": "a.csv"}},
            ]}],
        }},
        {"span_id": "tool", "parent_id": "model", "span_type": "TOOL",
         "tool_call_id": "c1", "name": "Read", "inputs": {"path": "a.csv"}, "outputs": "empty"},
    ]
    for chain in ([], [{"span_id": "chain", "parent_id": "root", "inputs": prompt}]):
        model = dict(spans[1], parent_id="chain" if chain else "root")
        steps = si.convert_mlflow({"spans": [spans[0], *chain, model, spans[2]]})["steps"]
        assert [(s["source"], s["message"]) for s in steps] == [("user", prompt), ("agent", text)]
        assert steps[1]["tool_calls"] == [{"tool_call_id": "c1", "function_name": "Read", "arguments": {"path": "a.csv"}}]
        assert steps[1]["observation"]["results"] == [{"source_call_id": "c1", "content": "empty"}]


def test_mlflow_named_conversation_without_ids_keeps_independent_turns():
    # The name-only pair is a copy. Another identical LLM exchange is a real turn.
    caller = [{"role": "system", "content": "Be concise"}, {"role": "user", "content": "Again"}]
    llm = {"name": "llm", "attributes": {
        "gen_ai.input.messages": caller, "mlflow.spanOutputs": json.dumps("OK"),
    }}
    spans = [
        {"name": "claude_code_conversation", "inputs": "Again", "outputs": "OK"},
        llm, llm,
        {"inputs": "More", "attributes": {"gen_ai.output.messages": [{"role": "assistant", "content": "Ready"}]}},
    ]
    steps = si.convert_mlflow({"spans": spans})["steps"]
    assert [(s["source"], s["message"]) for s in steps] == [
        ("user", "Again"), ("agent", "OK"), ("user", "Again"), ("agent", "OK"), ("user", "More"), ("agent", "Ready"),
    ]


def test_mlflow_repeated_prompt_after_replayed_history_is_new():
    user = {"role": "user", "content": "Again"}
    reply = {"role": "assistant", "content": "OK"}
    spans = [
        {"context": {"span_id": "root"}, "inputs": {"prompt": "Again"}, "outputs": {"reply": "OK"}},
        {"context": {"span_id": "chain"}, "parent_id": "root"},
        {"parent_id": "chain", "attributes": {"gen_ai.input.messages": [user], "gen_ai.output.messages": [reply]}},
        {"parent_id": "chain", "attributes": {"gen_ai.input.messages": [user, reply, user], "gen_ai.output.messages": [reply]}},
    ]
    steps = si.convert_mlflow({"spans": spans})["steps"]
    assert [(s["source"], s["message"]) for s in steps] == [("user", "Again"), ("agent", "OK")] * 2


def test_mlflow_tool_before_prompt_replay_stays_between_prompt_and_answer():
    spans = [
        {"name": "conversation", "span_id": "root", "inputs": "Count", "outputs": "Empty"},
        {"span_id": "read", "parent_span_id": "root", "span_type": "TOOL", "name": "Read",
         "inputs": {"path": "a.csv"}, "outputs": "No rows"},
        {"name": "llm", "parent_span_id": "root", "inputs": "Count", "outputs": "Empty"},
    ]
    steps = si.convert_mlflow({"spans": spans})["steps"]
    assert [(s["source"], s["message"]) for s in steps] == [("user", "Count"), ("agent", ""), ("agent", "Empty")]
    assert steps[1]["observation"]["results"] == [{"source_call_id": "read", "content": "No rows"}]


@pytest.mark.parametrize("replay_result", [False, True])
def test_mlflow_nested_tool_result_belongs_to_original_call_once(replay_result):
    prompt = {"role": "user", "content": "Count rows"}
    result = {"rows": 0, "access_token": "synthetic-private-field"}
    spans = [
        {"span_id": "root", "name": "conversation", "inputs": "Count rows", "outputs": "Empty"},
        {"span_id": "model", "parent_span_id": "root", "attributes": {
            "gen_ai.input.messages": [prompt],
            "gen_ai.output.messages": [{"role": "assistant", "parts": [
                {"type": "tool_call", "name": "Read", "id": "read-1"},  # Only the execution recorded arguments.
            ]}],
        }},
        {"span_id": "tool", "parent_span_id": "model", "name": "Read", "attributes": {
            "mlflow.spanType": json.dumps("TOOL"),
            "gen_ai.tool.call.id": json.dumps("read-1"),
            "mlflow.spanInputs": json.dumps({"path": "a.csv"}),
            "mlflow.spanOutputs": json.dumps(result),
        }},
        {"span_id": "answer", "parent_span_id": "root", "attributes": {
            "gen_ai.input.messages": [prompt, {"role": "tool", "parts": [
                {"type": "tool_call_response", "id": "read-1", "response": result},
            ]}] if replay_result else [],
            "gen_ai.output.messages": [{"role": "assistant", "content": "Empty"}],
        }},
    ]
    steps = si.convert_mlflow({"data": {"spans": spans}})["steps"]
    assert [(s["source"], s["message"]) for s in steps] == [("user", "Count rows"), ("agent", ""), ("agent", "Empty")]
    assert steps[1]["tool_calls"] == [{"tool_call_id": "read-1", "function_name": "Read", "arguments": {"path": "a.csv"}}]
    assert steps[1]["observation"]["results"] == [
        {"source_call_id": "read-1", "content": json.dumps({"access_token": "<redacted>", "rows": 0})},
    ]


@pytest.mark.parametrize("call_count", [1, 2])
def test_mlflow_tool_without_call_id_requires_unique_parent_call(call_count):
    args = {"path": "a.csv"}
    calls = [{"type": "tool_call", "name": "Read", "id": f"r{i}", "arguments": args} for i in range(call_count)]
    messages = {
        "gen_ai.input.messages": [{"role": "user", "content": "Check CSV"}],
        "gen_ai.output.messages": [{"role": "assistant", "parts": calls}],
    }
    spans = [
        {"span_id": "root", "attributes": messages},
        {"span_id": "model", "parent_span_id": "root", "attributes": messages},
        {"span_id": "exec", "parent_span_id": "model", "span_type": "TOOL", "name": "Read", "inputs": args, "outputs": 0},
    ]
    steps = si.convert_mlflow({"spans": spans})["steps"]
    assert steps[0]["source"] == "user"
    assert [c["tool_call_id"] for c in steps[1]["tool_calls"]] == [c["id"] for c in calls]
    if call_count == 1:
        assert len(steps) == 2
        assert steps[1]["observation"]["results"] == [{"source_call_id": "r0", "content": "0"}]
    else:
        assert len(steps) == 3 and "observation" not in steps[1]
        assert steps[2]["llm_call_count"] == 0
        assert steps[2]["observation"]["results"] == [{"source_call_id": "exec", "content": "0"}]


@pytest.mark.parametrize("source", ["span", "otel", "mlflow_attributes"])
def test_mlflow_tool_only_span_has_no_inferred_conversation(source):
    private_field = "synthetic-private-field"
    tool = {
        "span_id": "read-1", "name": "Read", "span_type": "TOOL",
        "inputs": {"path": "a.csv", "api_key": private_field}, "outputs": f"Empty {FAKE_BEARER}",
    }
    if source == "otel":
        tool = {"attributes": {
            "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "Read", "gen_ai.tool.call.id": "read-1",
            "gen_ai.tool.call.arguments": json.dumps(tool["inputs"]), "gen_ai.tool.call.result": tool["outputs"],
        }}
    elif source == "mlflow_attributes":
        tool = {"name": "Read", "inputs": None, "outputs": None, "attributes": {
            "mlflow.toolCallId": json.dumps("read-1"),
            "mlflow.spanInputs": json.dumps(tool["inputs"]), "mlflow.spanOutputs": json.dumps(tool["outputs"]),
        }}
    traj = si.convert_mlflow({"spans": [tool]})
    Trajectory.model_validate(traj)
    assert traj["steps"] == [{
        "step_id": 1, "source": "agent", "message": "", "llm_call_count": 0,
        "tool_calls": [{"tool_call_id": "read-1", "function_name": "Read", "arguments": {"path": "a.csv", "api_key": "<redacted>"}}],
        "observation": {"results": [{"source_call_id": "read-1", "content": "Empty <redacted>"}]},
    }]


def test_mlflow_keeps_parent_only_messages_and_repeated_sibling_exchanges():
    spans = [
        {"span_id": "root", "span_type": "AGENT", "inputs": "Run twice", "outputs": "Both passed"},
        {"parent_span_id": "root", "span_id": "a", "inputs": "Run", "outputs": "OK"},
        {"parent_span_id": "root", "span_id": "b", "inputs": "Run", "outputs": "OK"},
    ]
    steps = si.convert_mlflow({"spans": spans})["steps"]
    assert [(s["source"], s["message"]) for s in steps] == [
        ("user", "Run twice"), ("user", "Run"), ("agent", "OK"),
        ("user", "Run"), ("agent", "OK"), ("agent", "Both passed"),
    ]


def test_mlflow_export_inputs_outputs_and_message_blocks(tmp_path):
    # MLflow serializes span attributes as JSON strings. A gateway span can also
    # carry its own JSON-encoded message array. Prefer that over the span copy.
    trace = {
        "info": {"trace_id": "tr-synthetic"},
        "data": {"spans": [
            {"start_time_unix_nano": "20", "attributes": {
                "gen_ai.input.messages": json.dumps(json.dumps([
                    {"role": "user", "content": [{"type": "input_text", "text": "Try an empty file"}]},
                ])),
                "gen_ai.output.messages": json.dumps([
                    {"role": "assistant", "content": [{"type": "text", "text": "Handled empty files"}]},
                ]),
                "mlflow.spanInputs": json.dumps("duplicate input"),
                "mlflow.spanOutputs": json.dumps("duplicate output"),
            }},
            {"start_time_unix_nano": "10", "attributes": {
                "mlflow.llm.model": json.dumps("synthetic-model"),
                "mlflow.spanInputs": json.dumps({"task": "Read CSV", "api_key": "synthetic-private-field"}),
                "mlflow.spanOutputs": json.dumps(f"Parsed CSV {FAKE_BEARER}"),
            }},
        ]},
    }
    volume, inbox = tmp_path / "examples", tmp_path / "inbox"
    stage = inbox / "_staging" / "example"
    stage.mkdir(parents=True)
    (stage / "session.jsonl").write_text(json.dumps(trace))
    spark = _FakeIngestSpark()
    summary = si.ingest_example(
        volume, staging_volume=inbox, example_id="example", source_kind="mlflow",
        notes=json.dumps({"api_key": "synthetic-private-field", "comment": "keep"}),
        label="good", spark=spark, table=spark.examples_table,
    )
    assert summary["step_count"] == 4 and not stage.exists()
    assert spark.examples[0]["source_session_id"] == "tr-synthetic"
    assert json.loads(spark.examples[0]["notes"]) == {"api_key": "<redacted>", "comment": "keep"}
    stored = (volume / "example" / "trajectory.json").read_text()
    Trajectory.model_validate_json(stored)
    steps = json.loads(stored)["steps"]
    assert [s["source"] for s in steps] == ["user", "agent", "user", "agent"]
    assert json.loads(steps[0]["message"]) == {"task": "Read CSV", "api_key": "<redacted>"}
    assert steps[1]["model_name"] == "synthetic-model"
    assert [s["message"] for s in steps[1:]] == ["Parsed CSV <redacted>", "Try an empty file", "Handled empty files"]
    assert FAKE_BEARER not in stored and "synthetic-private-field" not in stored


@pytest.mark.parametrize("kind", ["codex", "claude_code"])
def test_staged_session_jsonl_scrubs_structured_and_raw_tool_arguments(tmp_path, kind):
    args = {"file": "prices.csv", "headers": {"Authorization": "synthetic-private-field"}}
    if kind == "codex":
        events = _synthetic_codex_events()
        events[2]["payload"]["arguments"] = json.dumps(args)
    else:
        events = _synthetic_claude_events()
        events[1]["message"]["content"][1]["input"] = args
    volume, inbox = tmp_path / "examples", tmp_path / "inbox"
    stage = inbox / "_staging" / kind
    _write_jsonl(stage / "session.jsonl", events)
    spark = _FakeIngestSpark()
    summary = si.ingest_example(
        volume, staging_volume=inbox, example_id=kind, source_kind=kind,
        label="partly", spark=spark, table=spark.examples_table,
    )
    assert summary["source_kind"] == kind and not stage.exists()
    assert spark.examples[0]["source_session_id"] == events[0].get("sessionId", "syn-codex-1")
    stored = (volume / kind / "trajectory.json").read_text()
    Trajectory.model_validate_json(stored)
    assert "prices.csv" in stored and "<redacted>" in stored
    assert "synthetic-private-field" not in stored and FAKE_DAPI not in stored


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
    """Verify volume/table grants live in Terraform only (excluding cap-trial/readers/admins) and save_example() matches Terraform columns."""
    vols = yaml.safe_load((REPO_ROOT / "bundles" / "core" / "resources" / "volumes.yml").read_text(encoding="utf-8"))
    bs = vols["resources"]["volumes"]["benchmark_sessions"]
    assert bs["name"] == "benchmark_sessions" and bs["volume_type"] == "MANAGED"
    # Inline DAB grants removed: DAB volume grants revoke unlisted principals; authoritative grants live in eval_results.tf.
    assert "grants" not in bs
    inbox = vols["resources"]["volumes"]["upload_inbox"]
    assert inbox["name"] == "upload_inbox" and inbox["volume_type"] == "MANAGED"
    assert inbox["catalog_name"] == "${var.catalog}"
    assert inbox["schema_name"] == "${resources.schemas.cap_evals_schema.name}"
    assert "grants" not in inbox

    tf = (REPO_ROOT / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    start = tf.index('resource "databricks_sql_table" "benchmark_examples"')
    rest = tf[start:]
    next_section = rest.find("\n# ---- ")
    block = rest[:next_section] if next_section != -1 else rest
    assert "prevent_destroy = true" in block
    assert "delta.appendOnly" not in block
    assert 'resource "databricks_grant" "benchmark_examples_eval"' in block
    assert 'resource "databricks_grant" "benchmark_sessions_eval"' in block
    assert 'resource "databricks_grant" "benchmark_sessions_approvers"' not in block
    assert 'resource "databricks_grant" "upload_inbox_eval"' in block
    assert 'resource "databricks_grant" "upload_inbox_approvers"' in block
    assert 'resource "databricks_grant" "approvers_evals"' in block
    assert 'resource "databricks_grant" "benchmark_examples_approvers"' in block
    assert 'resource "databricks_grant" "harbor_gate_results_approvers"' in block
    # cap-eval gets READ_VOLUME + WRITE_VOLUME on benchmark_sessions (zero approver grants on benchmark_sessions);
    # upload_inbox grants READ_VOLUME + WRITE_VOLUME to cap-eval and local.approvers_group only.
    eval_vol_block = block[block.index('resource "databricks_grant" "benchmark_sessions_eval"'):block.index('resource "databricks_grant" "upload_inbox_eval"')]
    assert 'privileges = ["READ_VOLUME", "WRITE_VOLUME"]' in eval_vol_block
    inbox_eval_block = block[block.index('resource "databricks_grant" "upload_inbox_eval"'):block.index('resource "databricks_grant" "upload_inbox_approvers"')]
    assert 'volume     = "${local.kit.catalog}.cap_evals.upload_inbox"' in inbox_eval_block
    assert 'privileges = ["READ_VOLUME", "WRITE_VOLUME"]' in inbox_eval_block
    inbox_approvers_block = block[block.index('resource "databricks_grant" "upload_inbox_approvers"'):block.index('resource "databricks_grant" "approvers_evals"')]
    assert 'volume     = "${local.kit.catalog}.cap_evals.upload_inbox"' in inbox_approvers_block
    assert 'principal  = local.approvers_group' in inbox_approvers_block
    assert 'privileges = ["READ_VOLUME", "WRITE_VOLUME"]' in inbox_approvers_block
    for forbidden in ("trial.application_id", '"admins"', "admin_app_sp", "session_reviewers", "transcript_readers"):
        assert forbidden not in block
    assert block.count('resource "databricks_grant"') == 7

    tf_cols = re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', block)
    traj = si.convert_agent_turns([{"time": "2026-11-28T12:00:00Z", "prompt": "Hi", "reply": "Hello"}])
    row = si.save_example(tmp_path, "ex-schema", traj, source_kind="agent_turns", label="good")
    assert list(row.keys()) == tf_cols


# ---- S5b: Daily retention purge_table_expired, main() CLI & cap-benchmark-retention Job ----


class _FakeRow:
    """Minimal PySpark Row fake exposing .asDict()."""

    def __init__(self, data: dict):
        self._data = dict(data)

    def asDict(self) -> dict:
        return dict(self._data)


class _FakeRetentionSpark:
    """Minimal in-memory Spark fake for cap_evals.benchmark_examples SELECT/UPDATE retention tests.

    Parses the UPDATE SET clause and executes mutations lazily inside `.collect()` so dropping any SET assignment
    (e.g., `notes = NULL`, `source_session_id = NULL`) or omitting `.collect()` fails tests genuinely.
    """

    def __init__(
        self,
        table: str,
        rows: list[dict],
        *,
        exists: bool = True,
        fail_update_for: set[str] | None = None,
        return_naive_dt: bool = False,
    ):
        self.table = table
        self.rows = [dict(r) for r in rows]
        self.exists = exists
        self.fail_update_for = set(fail_update_for or ())
        self.return_naive_dt = return_naive_dt
        self.queries: list[tuple[str, dict]] = []
        self.table_exists_calls: list[str] = []
        self.conf_calls: list[tuple[str, str]] = []
        self.catalog = type("Cat", (), {"tableExists": lambda _s, name: self._table_exists(name)})()
        self.conf = type("Conf", (), {"set": lambda _s, k, v: self.conf_calls.append((k, v))})()

    def _table_exists(self, name: str) -> bool:
        self.table_exists_calls.append(name)
        return self.exists and name == self.table

    def sql(self, query: str, args: dict | None = None):
        params = dict(args or {})
        self.queries.append((query, params))
        if query.startswith("SELECT "):
            assert "notes" not in query and "source_session_id" not in query
            cutoff = si._parse_dt(params["cutoff"])
            assert cutoff is not None
            matched = []
            for r in self.rows:
                exp = si._parse_dt(r.get("retention_expires_at"))
                if r.get("active") is True and exp is not None and exp <= cutoff:
                    ret_exp = exp.replace(tzinfo=None) if self.return_naive_dt else r["retention_expires_at"]
                    matched.append(_FakeRow({"example_id": r["example_id"], "active": r["active"], "retention_expires_at": ret_exp}))
            return type("Res", (), {"collect": lambda _s: matched})()
        if query.startswith("UPDATE "):
            m = re.match(r"^UPDATE\s+\S+\s+SET\s+(.+?)\s+WHERE\s+(.+)$", query)
            assert m, f"Unparseable UPDATE SQL: {query}"
            assignments = [part.strip() for part in m.group(1).split(",")]

            def _exec_update() -> list:
                eid = params["example_id"]
                if eid in self.fail_update_for:
                    raise RuntimeError(f"transient Delta UPDATE error for {eid}")
                for r in self.rows:
                    if r["example_id"] == eid and r.get("active") is True:
                        for item in assignments:
                            col, _, expr = item.partition("=")
                            col, expr = col.strip(), expr.strip()
                            if expr.lower() == "false":
                                r[col] = False
                            elif expr.upper() == "NULL":
                                r[col] = None
                            elif expr == "CAST(:deleted_at AS TIMESTAMP)":
                                dt = si._parse_dt(params["deleted_at"])
                                assert dt is not None
                                r[col] = dt.isoformat()
                            elif expr == ":deleted_by":
                                r[col] = params["deleted_by"]
                            else:
                                raise AssertionError(f"Unsupported UPDATE assignment: {item}")
                return []

            return type("Res", (), {"collect": lambda _s: _exec_update()})()
        raise AssertionError(f"Unexpected SQL: {query}")


def test_purge_table_expired_zero_rows_missing_table_and_guards(tmp_path):
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    now = datetime(2026, 12, 30, 6, 30, tzinfo=timezone.utc)

    # Missing table -> returns [] and executes zero SQL queries.
    spark_missing = _FakeRetentionSpark("cat.cap_evals.benchmark_examples", [], exists=False)
    assert si.purge_table_expired(spark_missing, vol, "cat.cap_evals.benchmark_examples", now=now) == []
    assert spark_missing.table_exists_calls == ["cat.cap_evals.benchmark_examples"]
    assert spark_missing.queries == []

    # Zero rows (usual adopter state) -> 1 SELECT only, zero UPDATEs, zero filesystem writes.
    spark_empty = _FakeRetentionSpark("cat.cap_evals.benchmark_examples", [])
    assert si.purge_table_expired(spark_empty, vol, "cat.cap_evals.benchmark_examples", now=now) == []
    assert len(spark_empty.queries) == 1 and spark_empty.queries[0][0].startswith("SELECT ")
    assert list(vol.iterdir()) == []

    # Rejects non-plain table names (SQL injection guard) and blank deleted_by BEFORE any tableExists or sql call.
    spark_guard = _FakeRetentionSpark("cat.cap_evals.benchmark_examples", [])
    for bad_table in ("benchmark_examples", "cat.cap_evals.t; DROP TABLE x", "a.b.c.d", "`cat`.cap_evals.t"):
        with pytest.raises(ValueError):
            si.purge_table_expired(spark_guard, vol, bad_table, now=now)
    with pytest.raises(ValueError):
        si.purge_table_expired(spark_guard, vol, "cat.cap_evals.benchmark_examples", deleted_by="  ", now=now)
    assert spark_guard.table_exists_calls == []
    assert spark_guard.queries == []

    # Hostile example_id (path traversal, non-string) and symlinked dir fail in BOTH --dry-run and live mode with zero UPDATEs.
    outside = tmp_path / "escape"
    outside.mkdir()
    (outside / "keep.txt").write_text("do not delete", encoding="utf-8")
    symlink_ex = vol / "ex-symlink"
    symlink_ex.symlink_to(outside)
    for hostile_id in ("../escape", 123, "ex-symlink"):
        hostile_row = {
            "example_id": hostile_id,
            "active": True,
            "retention_expires_at": "2026-12-01T00:00:00+00:00",
        }
        for dry_run in (True, False):
            spark_hostile = _FakeRetentionSpark("cat.cap_evals.benchmark_examples", [hostile_row])
            with pytest.raises(ValueError):
                si.purge_table_expired(spark_hostile, vol, "cat.cap_evals.benchmark_examples", dry_run=dry_run, now=now)
            assert all(q.startswith("SELECT ") for q, _ in spark_hostile.queries)
            assert (outside / "keep.txt").read_text(encoding="utf-8") == "do not delete"


def test_purge_table_expired_naive_datetime_and_missing_volume_root(tmp_path):
    """Handles PySpark-style naive UTC datetime rows and an absent volume_root idempotently."""
    missing_vol = tmp_path / "does_not_exist_yet"
    now = datetime(2026, 12, 5, 6, 30, tzinfo=timezone.utc)
    row = {
        "example_id": "ex-naive-dt",
        "active": True,
        "retention_expires_at": datetime(2026, 12, 1, 0, 0),  # PySpark naive UTC datetime
        "notes": "Private note",
        "source_session_id": "sess-naive",
    }
    spark = _FakeRetentionSpark("cat.cap_evals.benchmark_examples", [row], return_naive_dt=True)
    assert si.purge_table_expired(spark, missing_vol, "cat.cap_evals.benchmark_examples", now=now) == ["ex-naive-dt"]
    assert not missing_vol.exists()
    assert spark.rows[0]["active"] is False
    assert spark.rows[0]["notes"] is None
    assert spark.rows[0]["source_session_id"] is None
    assert spark.rows[0]["deleted_by"] == "retention"
    assert spark.rows[0]["deleted_at"] == now.isoformat()


def test_purge_table_expired_volume_first_ordering_crash_recovery_dry_run_and_cli(tmp_path, monkeypatch, capsys):
    import sys
    import types

    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    traj = si.convert_agent_turns([{"time": "2026-11-28T12:00:00Z", "prompt": "Fix bug", "reply": "Fixed."}])
    t0 = datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc)
    now = datetime(2026, 12, 5, 6, 30, tzinfo=timezone.utc)

    exp1 = si.mark_adopted(
        si.save_example(vol, "ex-expired-1", traj, source_kind="agent_turns", label="good",
                        source_session_id="secret-sess-99", notes="Personal note for Casey Rivera", now=t0),
        now=t0,
    )
    # Include nested generated/<gen_id>/runs/ (S5) inside expired example dir to prove retention removes it too.
    nested = vol / "ex-expired-1" / "generated" / "gen-1" / "runs" / "run-a"
    nested.mkdir(parents=True)
    (nested / "trajectory.json").write_text('{"steps": []}', encoding="utf-8")

    exp2 = si.mark_adopted(
        si.save_example(vol, "ex-expired-2", traj, source_kind="agent_turns", label="bad",
                        source_session_id="secret-sess-88", notes="Private note", now=t0),
        now=t0,
    )
    fresh = si.mark_adopted(
        si.save_example(vol, "ex-fresh", traj, source_kind="agent_turns", label="good", notes="Keep me", now=t0),
        now=datetime(2026, 11, 20, 0, 0, tzinfo=timezone.utc),  # expires 2026-12-20 > now
    )
    unadopted = si.save_example(vol, "ex-unadopted", traj, source_kind="agent_turns", label="partly", now=t0)
    already_inactive = {**exp1, "example_id": "ex-inactive", "active": False, "notes": None, "source_session_id": None}

    # 1. --dry-run deletes nothing, updates nothing, sets UTC timezone, and prints ONLY example_ids (never notes/session_id).
    table = "cat.cap_evals.benchmark_examples"
    spark_dry = _FakeRetentionSpark(table, [exp1, exp2, fresh, unadopted, already_inactive])
    fake_sql = types.ModuleType("pyspark.sql")
    fake_sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark_dry))
    monkeypatch.setitem(sys.modules, "pyspark", types.ModuleType("pyspark"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql)
    orig_utc_now = si._utc_now
    monkeypatch.setattr(si, "_utc_now", lambda dt=None: now if dt is None else orig_utc_now(dt))

    assert si.main(["--volume", str(vol), "--table", table, "--dry-run"]) is None
    assert spark_dry.conf_calls == [("spark.sql.session.timeZone", "UTC")]
    dry_out = capsys.readouterr().out
    assert "dry-run: 2 expired examples: ex-expired-1, ex-expired-2" in dry_out
    assert "Casey Rivera" not in dry_out and "secret-sess" not in dry_out
    assert (vol / "ex-expired-1").is_dir() and (vol / "ex-expired-2").is_dir()
    assert all(q.startswith("SELECT ") for q, _ in spark_dry.queries)

    # 2. Volume-delete failure happens BEFORE Delta UPDATE -> row stays active for retry.
    bad_file = vol / "ex-bad-file"
    bad_file.write_text("not a dir", encoding="utf-8")
    bad_row = {**exp1, "example_id": "ex-bad-file"}
    spark_vol_err = _FakeRetentionSpark(table, [bad_row])
    with pytest.raises(ValueError, match="non-directory"):
        si.purge_table_expired(spark_vol_err, vol, table, now=now)
    assert spark_vol_err.rows[0]["active"] is True
    assert all(q.startswith("SELECT ") for q, _ in spark_vol_err.queries)

    # 3. Transient Delta UPDATE failure after volume delete -> volume dir is gone, row stays active, and next run finishes cleanly.
    spark_retry = _FakeRetentionSpark(table, [exp1, exp2, fresh, unadopted, already_inactive], fail_update_for={"ex-expired-2"})
    with pytest.raises(RuntimeError, match="transient Delta UPDATE"):
        si.purge_table_expired(spark_retry, vol, table, now=now)
    by_id = {r["example_id"]: r for r in spark_retry.rows}
    assert not (vol / "ex-expired-1").exists() and by_id["ex-expired-1"]["active"] is False
    assert not (vol / "ex-expired-2").exists() and by_id["ex-expired-2"]["active"] is True  # volume deleted, UPDATE pending retry

    # Next run (transient error cleared) retries ex-expired-2 idempotently via main() CLI and prints only example_id.
    spark_retry.fail_update_for.clear()
    fake_sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark_retry))
    assert si.main(["--volume", str(vol), "--table", table]) is None
    assert spark_retry.conf_calls == [("spark.sql.session.timeZone", "UTC")]
    live_out = capsys.readouterr().out
    assert "purged: 1 expired examples: ex-expired-2" in live_out
    assert "Casey Rivera" not in live_out and "secret-sess" not in live_out and "Private note" not in live_out
    by_id = {r["example_id"]: r for r in spark_retry.rows}
    for eid in ("ex-expired-1", "ex-expired-2"):
        assert by_id[eid]["active"] is False and by_id[eid]["notes"] is None and by_id[eid]["source_session_id"] is None
        assert by_id[eid]["deleted_by"] == "retention" and by_id[eid]["deleted_at"] == now.isoformat()
    # Unexpired and unadopted rows + volume dirs remain intact.
    assert by_id["ex-fresh"]["active"] is True and by_id["ex-fresh"]["notes"] == "Keep me" and (vol / "ex-fresh").is_dir()
    assert by_id["ex-unadopted"]["active"] is True and (vol / "ex-unadopted").is_dir()
    # Idempotent third run finds 0 expired rows and writes nothing.
    prev_queries = len(spark_retry.queries)
    assert si.purge_table_expired(spark_retry, vol, table, now=now) == []
    assert len(spark_retry.queries) == prev_queries + 1


def test_session_intake_wheel_dispatch_without_evals_harbor_on_sys_path(tmp_path, monkeypatch, capsys):
    """Mirrors `cap_kit_evals.run()` (`sys.path = [script.parent]` + `runpy.run_path`), proving no top-level `cap_harbor` import."""
    import runpy
    import sys
    import types

    script = REPO_ROOT / "evals" / "harbor" / "cap_harbor" / "session_intake.py"
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    table = "cat.cap_evals.benchmark_examples"
    spark = _FakeRetentionSpark(table, [])
    fake_sql = types.ModuleType("pyspark.sql")
    fake_sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark))

    saved_modules = {k: v for k, v in sys.modules.items() if k == "cap_harbor" or k.startswith("cap_harbor.")}
    for k in saved_modules:
        monkeypatch.delitem(sys.modules, k, raising=False)
    monkeypatch.setitem(sys.modules, "pyspark", types.ModuleType("pyspark"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql)
    harbor_dir = str((REPO_ROOT / "evals" / "harbor").resolve())
    filtered_path = [p for p in sys.path if Path(p or ".").resolve() != Path(harbor_dir)]
    monkeypatch.setattr(sys, "path", [str(script.parent), *filtered_path])
    monkeypatch.setattr(sys, "argv", [str(script), "--volume", str(vol), "--table", table])

    runpy.run_path(str(script), run_name="__main__")
    assert "purged: 0 expired examples" in capsys.readouterr().out
    assert spark.conf_calls == [("spark.sql.session.timeZone", "UTC")]
    assert len(spark.queries) == 1


def test_cap_benchmark_retention_job_is_standalone_daily_and_always_unpaused():
    jobs = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    reg = jobs["resources"]["jobs"]["cap_harbor_regression"]
    job = jobs["resources"]["jobs"]["cap_benchmark_retention"]
    assert job["name"] == "cap-benchmark-retention"
    assert job["email_notifications"] == reg["email_notifications"]
    assert job["run_as"] == {"service_principal_name": "${var.eval_application_id}"}
    assert job["max_concurrent_runs"] == 1
    assert job["schedule"] == {"quartz_cron_expression": "0 30 6 * * ?", "timezone_id": "UTC", "pause_status": "UNPAUSED"}
    assert job["environments"] == [{"environment_key": "base", "spec": reg["environments"][0]["spec"]}]
    [task] = job["tasks"]
    assert task["task_key"] == "purge_expired" and task["environment_key"] == "base"
    assert task["max_retries"] == 0 and task["disable_auto_optimization"] is True and task["timeout_seconds"] == 900
    wheel = task["python_wheel_task"]
    assert wheel["package_name"] == "cap_kit_evals" and wheel["entry_point"] == "run"
    assert wheel["parameters"] == [
        "evals/harbor/cap_harbor/session_intake.py",
        "--volume", "/Volumes/${var.catalog}/cap_evals/benchmark_sessions",
        "--staging-volume", "/Volumes/${var.catalog}/cap_evals/upload_inbox",
        "--table", "${var.catalog}.cap_evals.benchmark_examples",
        "--cassettes-volume", "/Volumes/${var.catalog}/cap_evals/mcp_cassettes",
        "--reader-recovery", "${var.environment}",
    ]
    bundle = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "databricks.yml").read_text(encoding="utf-8"))
    assert not any("retention" in k for k in (bundle.get("variables") or {}))


# ---- S6a: --ingest mode, stale _staging sweep, and per-Job permissions ----

_REVIEWER = "reviewer@example.invalid"


def _hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _turn_json(turn):
    timestamp = si._parse_dt(turn.get("time"))
    micros = (timestamp - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(microseconds=1) if timestamp else None
    fields = ("client_session_id", "request_id", "time_us", "coding_agent", "agent_version",
              "destination_model", "prompt", "reply", "tool_calls", "tool_results")
    record = {name: turn.get(name) for name in fields}
    record["time_us"] = micros
    return json.dumps(record, ensure_ascii=False, separators=(",", ":"))


def _selection(kind, sid, records):
    # Model the authorized SQL projection, independent of the worker's verifier.
    data = [_turn_json(row) if kind == "agent_turns" else json.dumps(row["inputs"]) for row in records]
    digests = "".join(sorted(map(_hash, data)))
    revision = _hash("v1|" + kind + "|" + _hash(_REVIEWER) + "|" + digests)
    return "v1~" + _hash(sid) + "~" + revision


class _FakeIngestSpark:
    """In-memory Spark fake supporting agent_turns, session_review, and benchmark_examples SELECT/INSERT.

    Parses INSERT INTO column lists and VALUES expressions lazily inside `.collect()` so omitting `.collect()`,
    dropping a column, or passing Python `None` in Spark Connect `args` fails tests genuinely.
    """

    def __init__(
        self,
        turns: list[dict] | None = None,
        reviews: list[dict] | None = None,
        *,
        examples_table: str = "cat.cap_evals.benchmark_examples",
        examples: list[dict] | None = None,
        fail_insert: bool = False,
    ):
        self.turns = list(turns or [])
        self.reviews = list(reviews or [])
        self.examples_table = examples_table
        self.examples: list[dict] = [dict(r) for r in (examples or [])]
        self.fail_insert = fail_insert
        self.queries: list[tuple[str, dict]] = []
        self.conf_calls: list[tuple[str, str]] = []
        self.conf = type("Conf", (), {"set": lambda _s, k, v: self.conf_calls.append((k, v))})()

    def sql(self, query: str, args: dict | None = None):
        params = dict(args or {})
        self.queries.append((query, params))
        key = params.get("session_key")
        if "FROM cat.cap_traces.agent_turns" in query:
            assert f"SELECT {si.SESSION_TURN_JSON} AS snapshot" in query
            assert "WHERE sha2(client_session_id, 256) = :session_key" in query
            matched = [_FakeRow({"snapshot": _turn_json(t)}) for t in self.turns if _hash(t["client_session_id"]) == key]
            return type("Res", (), {"collect": lambda _s: matched})()
        if "FROM cat.cap_evals.session_review" in query:
            assert "WHERE sha2(get_json_object(inputs, '$.session_id'), 256) = :session_key" in query
            matched = [_FakeRow({"snapshot": json.dumps(r["inputs"])}) for r in self.reviews if _hash(r["inputs"]["session_id"]) == key]
            return type("Res", (), {"collect": lambda _s: matched[:1]})()
        if query.startswith(f"SELECT 1 FROM {self.examples_table} "):
            assert "WHERE example_id = :example_id AND active = true" in query
            eid = params["example_id"]
            matched = [_FakeRow({"1": 1}) for r in self.examples if r.get("example_id") == eid and r.get("active") is True]
            return type("Res", (), {"collect": lambda _s: matched[:1]})()
        if query.startswith(f"INSERT INTO {self.examples_table} "):
            # Serverless Spark Connect rejects untyped Python None values in named SQL args.
            for k, v in params.items():
                assert v is not None, f"Spark SQL arg {k!r} must not be None (use CAST(NULL AS ...))"
            m = re.match(r"^INSERT INTO\s+\S+\s*\(([^)]+)\)\s*VALUES\s*\((.+)\)$", query)
            assert m, f"Unparseable INSERT SQL: {query}"
            cols = [c.strip() for c in m.group(1).split(",")]
            exprs = [e.strip() for e in m.group(2).split(",")]
            assert len(cols) == len(exprs), f"Column/value count mismatch: {len(cols)} vs {len(exprs)}"

            def _exec_insert() -> list:
                if self.fail_insert:
                    raise RuntimeError("transient Delta INSERT error")
                row: dict[str, object] = {}
                for col, expr in zip(cols, exprs, strict=True):
                    if expr in ("CAST(NULL AS TIMESTAMP)", "CAST(NULL AS STRING)", "NULL"):
                        row[col] = None
                    elif expr == "true":
                        row[col] = True
                    elif expr == "false":
                        row[col] = False
                    elif expr.startswith("CAST(:") and expr.endswith(" AS TIMESTAMP)"):
                        key = expr[len("CAST(:"):-len(" AS TIMESTAMP)")]
                        dt = si._parse_dt(params[key])
                        assert dt is not None
                        row[col] = dt.isoformat()
                    elif expr.startswith("CAST(:") and expr.endswith(" AS BIGINT)"):
                        key = expr[len("CAST(:"):-len(" AS BIGINT)")]
                        row[col] = int(params[key])
                    elif expr.startswith(":"):
                        row[col] = params[expr[1:]]
                    else:
                        raise AssertionError(f"Unsupported INSERT value expression for {col}: {expr}")
                self.examples.append(row)
                return []

            return type("Res", (), {"collect": lambda _s: _exec_insert()})()
        raise AssertionError(f"Unexpected ingest SQL: {query}")


def test_ingest_example_mlflow_claude_code_and_codex_redacts_and_cleans_staging(tmp_path, capsys):
    vol = tmp_path / "benchmark_sessions"
    stage = vol / "_staging" / "ex-mlflow"
    stage.mkdir(parents=True)
    secret_tok = "dapi" + "0123456789abcdef0123456789abcdef"
    mlflow_doc = {
        "info": {"trace_id": "tr-1", "tags": {"coding_agent": "claude-code"}},
        "data": {
            "spans": [
                {
                    "name": "turn",
                    "span_type": "LLM",
                    "inputs": {"prompt": f"Use token {secret_tok} to fix bug"},
                    "outputs": {"reply": "Fixed it."},
                }
            ]
        },
    }
    (stage / "trace.json").write_text(json.dumps(mlflow_doc), encoding="utf-8")

    si.main([
        "--ingest",
        f"--volume={vol}",
        "--example-id=ex-mlflow",
        "--source-kind=mlflow",
        "--label=good",
        "--work-type=bug-fix",
        "--suite-goal=- Catch billing regressions",
        f"--notes=- Private note with {secret_tok}",
        "--created-by=admin@example.invalid",
    ])
    stdout = capsys.readouterr().out
    assert secret_tok not in stdout
    assert "Private note" not in stdout
    summary = json.loads(stdout)
    assert summary["example_id"] == "ex-mlflow" and summary["step_count"] >= 1
    assert not stage.exists(), "staging directory must be deleted immediately after ingest"
    stored_traj = (vol / "ex-mlflow" / "trajectory.json").read_text(encoding="utf-8")
    stored_meta = (vol / "ex-mlflow" / "metadata.json").read_text(encoding="utf-8")
    assert secret_tok not in stored_traj and secret_tok not in stored_meta
    assert "<redacted>" in stored_traj and "<redacted>" in stored_meta

    # Claude Code multi-file session dir (main jsonl + subagents/*.jsonl) hits multi-file staging path & redacts.
    cc_stage = vol / "_staging" / "ex-cc-multi"
    _write_jsonl(cc_stage / "syn-cc-1.jsonl", _synthetic_claude_events())
    _write_jsonl(cc_stage / "subagents" / "agent-1.jsonl", _synthetic_claude_events()[:2])
    cc_sum = si.ingest_example(vol, example_id="ex-cc-multi", source_kind="claude_code", label="good")
    assert cc_sum["example_id"] == "ex-cc-multi" and cc_sum["step_count"] >= 2 and not cc_stage.exists()
    cc_stored = (vol / "ex-cc-multi" / "trajectory.json").read_text(encoding="utf-8")
    assert FAKE_DAPI not in cc_stored and FAKE_BEARER not in cc_stored

    # Codex single rollout JSONL via --ingest.
    cx_stage = vol / "_staging" / "ex-codex"
    _write_jsonl(cx_stage / "rollout-1.jsonl", _synthetic_codex_events())
    cx_sum = si.ingest_example(vol, example_id="ex-codex", source_kind="codex", label="bad")
    assert cx_sum["example_id"] == "ex-codex" and cx_sum["step_count"] >= 1 and not cx_stage.exists()
    assert FAKE_DAPI not in (vol / "ex-codex" / "trajectory.json").read_text(encoding="utf-8")

    # Malformed upload raises clean ValueError (not raw JSONDecodeError) and deletes _staging/<id>/ in finally.
    bad_stage = vol / "_staging" / "ex-malformed"
    bad_stage.mkdir(parents=True)
    (bad_stage / "broken.json").write_text("{not valid json", encoding="utf-8")
    with pytest.raises(ValueError, match="invalid UTF-8 JSON"):
        si.ingest_example(vol, example_id="ex-malformed", source_kind="mlflow", label="bad")
    assert not bad_stage.exists()


def test_ingest_example_agent_turns_and_session_review_query_only_named_session(tmp_path, monkeypatch, capsys):
    import sys
    import types

    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    private_field = "synthetic-private-field"
    turns = [
        {
            "client_session_id": "sess-target",
            "request_id": "request-1",
            "time": "2026-11-28T10:00:00Z",
            "coding_agent": "claude-code",
            "agent_version": "2.1.312",
            "destination_model": "claude-sonnet-4-5",
            "prompt": "Fix the off-by-one",
            "reply": "Updated loop bound.",
            "tool_calls": [{"id": "call-1", "name": "Read", "arguments": json.dumps({"api_key": private_field})}],
            "tool_results": [],
        },
        {
            "client_session_id": "sess-other",
            "time": "2026-11-28T10:01:00Z",
            "coding_agent": "claude-code",
            "agent_version": "2.1.312",
            "destination_model": "claude-sonnet-4-5",
            "prompt": "UNRELATED SECRET PROMPT",
            "reply": "No",
            "tool_calls": [],
            "tool_results": [],
        },
    ]
    reviews = [
        {
            "inputs": {
                "session_id": "rev-42",
                "coding_agent": "claude-code",
                "transcript": [{"turn": 1, "prompt": f"Check mask {FAKE_DAPI}", "reply": "Done."}],
            }
        }
    ]
    spark = _FakeIngestSpark(turns=turns, reviews=reviews)
    inbox = tmp_path / "upload_inbox"
    unrelated = inbox / "_staging" / "ex-turns" / "session.jsonl"
    _write_jsonl(unrelated, _synthetic_codex_events())

    # Exercise CLI `main(["--ingest", ...])` Spark setup + UTC timezone for `agent_turns`.
    fake_sql = types.ModuleType("pyspark.sql")
    fake_sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark))
    monkeypatch.setitem(sys.modules, "pyspark", types.ModuleType("pyspark"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql)
    si.main([
        "--ingest",
        f"--volume={vol}",
        f"--staging-volume={inbox}",
        f"--table={spark.examples_table}",
        "--example-id=ex-turns",
        "--source-kind=agent_turns",
        "--label=good",
        "--source-session-id=" + _selection("agent_turns", "sess-target", turns[:1]),
        "--created-by=" + _REVIEWER,
        "--turns-view=cat.cap_traces.agent_turns",
    ])
    s1 = json.loads(capsys.readouterr().out)
    assert s1["example_id"] == "ex-turns" and s1["step_count"] == 2
    assert unrelated.exists(), "A workspace import must not delete someone else's staged upload"
    query, params = next(q for q in spark.queries if "FROM cat.cap_traces.agent_turns" in q[0])
    assert "ORDER BY time, request_id" in query and params == {"session_key": _hash("sess-target")}
    assert spark.conf_calls == [("spark.sql.session.timeZone", "UTC")]
    stored = (vol / "ex-turns" / "trajectory.json").read_text(encoding="utf-8")
    assert "UNRELATED SECRET PROMPT" not in stored
    assert private_field not in stored and "<redacted>" in stored

    s2 = si.ingest_example(
        vol,
        example_id="ex-review",
        source_kind="session_review",
        label="partly",
        source_session_id=_selection("session_review", "rev-42", reviews),
        created_by=_REVIEWER,
        spark=spark,
        table=spark.examples_table,
        staging_volume=inbox,
        session_review_table="cat.cap_evals.session_review",
    )
    assert s2["example_id"] == "ex-review" and s2["step_count"] == 2
    assert s2["harness"] == "claude-code"
    assert FAKE_DAPI not in (vol / "ex-review" / "trajectory.json").read_text(encoding="utf-8")
    assert [(r["source_kind"], r["source_session_id"]) for r in spark.examples] == [
        ("agent_turns", "sess-target"), ("session_review", "rev-42"),
    ]
    query, params = next(q for q in spark.queries if "FROM cat.cap_evals.session_review" in q[0])
    assert params == {"session_key": _hash("rev-42")}
    assert "ORDER BY try_cast(get_json_object(inputs, '$.last_request_at') AS TIMESTAMP) DESC NULLS LAST" in query
    assert "try_cast(get_json_object(inputs, '$.queued_at') AS TIMESTAMP) DESC NULLS LAST, sha2(inputs, 256) ASC LIMIT 1" in query

    # Missing session does NOT echo raw session_id into error message; invalid table / empty sid refused.
    secret_sid = "sensitive-sid-999"
    with pytest.raises(ValueError) as exc_info:
        si.ingest_example(vol, example_id="ex-miss", source_kind="agent_turns", label="good",
                          source_session_id=_selection("agent_turns", secret_sid, turns[:1]), created_by=_REVIEWER,
                          spark=spark, turns_view="cat.cap_traces.agent_turns")
    assert secret_sid not in str(exc_info.value)
    with pytest.raises(ValueError, match="plain three-part identifier"):
        si.ingest_example(vol, example_id="ex-bad-tbl", source_kind="agent_turns", label="good", source_session_id="x", spark=spark, turns_view="a.b; DROP")
    with pytest.raises(ValueError, match="source_session_id"):
        si.ingest_example(vol, example_id="ex-no-sid", source_kind="agent_turns", label="good", source_session_id="", spark=spark, turns_view="cat.cap_traces.agent_turns")


@pytest.mark.parametrize("relative", [
    "docs/quickstart.md", ".agents/skills/kit-admin/evals.md", ".agents/skills/kit-admin/evals-reference.md",
])
def test_workspace_intake_guidance_requires_fresh_review_on_upgrade(relative):
    text = (REPO_ROOT / relative).read_text()
    assert "source_session_id=<session_id>" not in text
    assert "Pick from workspace" in text and "random example ID" in text
    assert "bare" in text and "source_session_id" in text and "rolling upgrade" in text.lower()
    assert "select again" in text or "select the session again" in text or "fresh selection" in text


def test_turn_projection_matches_the_authorized_sql_exactly():
    source = (REPO_ROOT / "bundles/admin/app/server/benchmarks.ts").read_text()
    projection = source.split("export const SESSION_TURN_JSON =", 1)[1].split(";", 1)[0]
    assert "".join(re.findall(r'"([^"]+)"', projection)) == si.SESSION_TURN_JSON
    for field in ("client_session_id", "request_id", "coding_agent", "agent_version", "destination_model",
                  "prompt", "reply", "tool_calls", "tool_results"):
        assert f"'{field}', {field}" in si.SESSION_TURN_JSON
    assert "'time_us', unix_micros(time)" in si.SESSION_TURN_JSON


@pytest.mark.parametrize("kind", ["agent_turns", "session_review"])
@pytest.mark.parametrize("drift", ["added", "replace", "missing", "actor", "legacy", "corrupt", "unreadable"])
def test_workspace_consent_refuses_drift_before_any_write(tmp_path, monkeypatch, kind, drift):
    sid = "synthetic:private/session"
    turn = {"client_session_id": sid, "request_id": "r1", "time": "2026-11-28T12:00:00.000001Z",
            "coding_agent": "codex", "prompt": "Reviewed", "reply": "Done", "tool_results": []}
    snapshot = {"inputs": {"session_id": sid, "transcript": [turn], "last_request_at": turn["time"]}}
    reference = _selection(kind, sid, [turn] if kind == "agent_turns" else [snapshot])
    assert sid not in reference
    spark = _FakeIngestSpark(turns=[turn], reviews=[snapshot])
    caller = _REVIEWER
    if drift == "added":
        # A late turn may even sort before the reviewed last request.
        extra = {**turn, "request_id": "r0", "prompt": "private-new-content"}
        spark.turns.insert(0, extra)
        spark.reviews.insert(0, {"inputs": {**snapshot["inputs"], "transcript": [extra, turn]}})
    elif drift == "replace":
        # Exactly the same session ID, request ID, timestamp, count, harness and model.
        turn["tool_results"] = [{"id": "tool", "response": "private-new-content"}]
    elif drift == "missing":
        spark.turns.clear()
        spark.reviews.clear()
    elif drift == "actor":
        caller = "other@example.invalid"
    elif drift == "legacy":
        reference = sid
    elif drift == "corrupt":
        reference = reference[:-1]
    else:
        original = spark.sql

        def unavailable(query, args):
            if " AS snapshot " in query:
                raise RuntimeError(f"private-new-content {sid}")
            return original(query, args)

        spark.sql = unavailable
    monkeypatch.setattr(si, "save_example", lambda *a, **kw: pytest.fail("drift reached storage"))
    with pytest.raises(ValueError) as error:
        si.ingest_example(tmp_path, example_id="blocked", source_kind=kind, label="good", created_by=caller,
                          source_session_id=reference, spark=spark, table=spark.examples_table,
                          turns_view="cat.cap_traces.agent_turns", session_review_table="cat.cap_evals.session_review")
    assert sid not in str(error.value) and "private-new-content" not in str(error.value)
    assert not spark.examples and not list(tmp_path.iterdir())
    assert all(query.startswith("SELECT ") for query, _ in spark.queries)


def test_worker_converts_only_the_single_read_it_verified(tmp_path):
    sid = "synthetic-session"
    turns = [
        {"client_session_id": sid, "request_id": "r1", "time": "2026-11-28T12:00:00.123456Z", "prompt": "First ✓"},
        {"client_session_id": sid, "request_id": "r2", "time": "2026-11-28T12:00:01Z", "reply": "Done."},
    ]
    spark = _FakeIngestSpark(turns=turns)
    # The warehouse aggregate must not depend on partition order.
    reference = _selection("agent_turns", sid, list(reversed(turns)))
    si.ingest_example(tmp_path, example_id="accepted", source_kind="agent_turns", label="good", created_by=_REVIEWER,
                      source_session_id=reference, spark=spark, table=spark.examples_table,
                      turns_view="cat.cap_traces.agent_turns")
    assert len([q for q, _ in spark.queries if "agent_turns" in q]) == 1
    assert spark.examples[0]["source_session_id"] == sid
    steps = json.loads((tmp_path / "accepted/trajectory.json").read_bytes())["steps"]
    assert [step["message"] for step in steps] == ["First ✓", "Done."]
    assert ".123456" in steps[0]["timestamp"]


def test_ingest_staging_symlink_regular_file_and_size_limit_refused(tmp_path):
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    outside = tmp_path / "outside.json"
    outside.write_text('{"data": {"spans": []}}', encoding="utf-8")

    # Symlinked volume_root refused in both staging_dir() and sweep_stale_staging().
    vol_link = tmp_path / "vol-link"
    vol_link.symlink_to(vol)
    with pytest.raises(ValueError, match="volume_root must not be a symlink"):
        si.staging_dir(vol_link, "ex-a")
    with pytest.raises(ValueError, match="volume_root must not be a symlink"):
        si.sweep_stale_staging(vol_link)

    # Symlink at _staging/<id> refused.
    stage_sym = vol / "_staging" / "ex-sym"
    stage_sym.parent.mkdir(parents=True)
    stage_sym.symlink_to(tmp_path)
    with pytest.raises(ValueError, match="symlink"):
        si.ingest_example(vol, example_id="ex-sym", source_kind="mlflow", label="good")
    stage_sym.unlink()

    # Nested symlink file inside _staging/<id>/ refused AND stage dir cleaned up in finally.
    nested_sym = vol / "_staging" / "ex-nested-sym"
    nested_sym.mkdir(parents=True)
    (nested_sym / "evil.json").symlink_to(outside)
    with pytest.raises(ValueError, match="symlink"):
        si.ingest_example(vol, example_id="ex-nested-sym", source_kind="mlflow", label="good")
    assert not nested_sym.exists()

    # Regular file at _staging/<id> raises ValueError (not NotADirectoryError) AND is unlinked in finally.
    reg_file = vol / "_staging" / "ex-reg-file"
    reg_file.write_text("raw unredacted secret", encoding="utf-8")
    with pytest.raises(ValueError, match="staging directory not found"):
        si.ingest_example(vol, example_id="ex-reg-file", source_kind="mlflow", label="good")
    assert not reg_file.exists()

    big_stage = vol / "_staging" / "ex-big"
    big_stage.mkdir(parents=True)
    (big_stage / "huge.json").write_bytes(b"a" * (si.MAX_STAGING_BYTES + 1))
    with pytest.raises(ValueError, match="exceeds"):
        si.ingest_example(vol, example_id="ex-big", source_kind="mlflow", label="good")
    assert not big_stage.exists()


def test_sweep_stale_staging_and_purge_table_expired_integration(tmp_path, capsys):
    import os

    vol = tmp_path / "benchmark_sessions"
    old_stage = vol / "_staging" / "ex-stale"
    fresh_stage = vol / "_staging" / "ex-fresh"
    empty_stage = vol / "_staging" / "ex-empty"
    old_stage.mkdir(parents=True)
    fresh_stage.mkdir(parents=True)
    empty_stage.mkdir(parents=True)
    old_file = old_stage / "raw.jsonl"
    fresh_file = fresh_stage / "raw.jsonl"
    old_file.write_text("stale\n", encoding="utf-8")
    fresh_file.write_text("fresh\n", encoding="utf-8")

    now = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
    old_ts = (now - timedelta(hours=25)).timestamp()
    fresh_ts = (now - timedelta(hours=2)).timestamp()
    # Set file mtimes, and intentionally set fresh_stage and empty_stage dir mtime=0
    # (UC Volume directory prefixes synthesize dir mtime; sweep must trust newest file mtime only).
    os.utime(old_file, (old_ts, old_ts))
    os.utime(old_stage, (fresh_ts, fresh_ts))
    os.utime(fresh_file, (fresh_ts, fresh_ts))
    os.utime(fresh_stage, (0, 0))
    os.utime(empty_stage, (0, 0))

    # Dry-run lists stale without deleting, keeps dir-mtime=0 with fresh file and empty folder.
    assert si.sweep_stale_staging(vol, dry_run=True, now=now) == ["ex-stale"]
    assert old_stage.exists() and fresh_stage.exists() and empty_stage.exists()
    out_dry = capsys.readouterr().out
    assert "ex-stale" in out_dry
    assert "ex-fresh" not in out_dry and "ex-empty" not in out_dry

    # purge_table_expired sweeps stale staging even when the Delta table has zero expired rows.
    spark = _FakeRetentionSpark("cat.cap_evals.benchmark_examples", [])
    assert si.purge_table_expired(spark, vol, "cat.cap_evals.benchmark_examples", now=now) == []
    assert not old_stage.exists() and fresh_stage.exists() and empty_stage.exists()
    out_real = capsys.readouterr().out
    assert "ex-stale" in out_real
    assert "raw.jsonl" not in out_real


def test_sweep_stale_skills_staging_folders_and_symlink_guards(tmp_path, capsys, monkeypatch):
    import os

    vol = tmp_path / "benchmark_sessions"
    user_stale_only = "0123456789abcdef"
    user_mixed = "fedcba9876543210"
    old_a = vol / "_skills_staging" / user_stale_only / "stg-aaaaaaaaaaaaaaaaaaaaaaaa"
    old_b = vol / "_skills_staging" / user_mixed / "stg-bbbbbbbbbbbbbbbbbbbbbbbb"
    fresh_c = vol / "_skills_staging" / user_mixed / "stg-cccccccccccccccccccccccc"
    empty_e = vol / "_skills_staging" / user_mixed / "stg-eeeeeeeeeeeeeeeeeeeeeeee"
    for d in (old_a, old_b, fresh_c):
        d.mkdir(parents=True)
        (d / "SKILL.md").write_text("---\nname: s\ndescription: \"d\"\n---\n\n# Body\n", encoding="utf-8")
    (fresh_c / "refs").mkdir()
    (fresh_c / "refs" / "helper.txt").write_text("nested fresh\n", encoding="utf-8")
    empty_e.mkdir(parents=True)

    now = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
    old_ts = (now - timedelta(hours=25)).timestamp()
    fresh_ts = (now - timedelta(hours=2)).timestamp()
    # All files in old_a/old_b are >24h (even with fresh dir mtime); fresh_c has dir mtime=0 and
    # old SKILL.md but a fresh nested file so newest file mtime keeps it; empty_e has dir mtime=0 and no files.
    os.utime(old_a / "SKILL.md", (old_ts, old_ts))
    os.utime(old_a, (fresh_ts, fresh_ts))
    os.utime(old_b / "SKILL.md", (old_ts, old_ts))
    os.utime(old_b, (fresh_ts, fresh_ts))
    os.utime(fresh_c / "SKILL.md", (old_ts, old_ts))
    os.utime(fresh_c / "refs" / "helper.txt", (fresh_ts, fresh_ts))
    os.utime(fresh_c, (0, 0))
    os.utime(empty_e, (0, 0))

    # Dry-run reports stale _skills_staging entries without deleting
    dry = si.sweep_stale_staging(vol, dry_run=True, now=now)
    assert dry == [
        f"_skills_staging/{user_stale_only}/stg-aaaaaaaaaaaaaaaaaaaaaaaa",
        f"_skills_staging/{user_mixed}/stg-bbbbbbbbbbbbbbbbbbbbbbbb",
    ]
    assert old_a.exists() and old_b.exists() and fresh_c.exists() and empty_e.exists()
    capsys.readouterr()

    # Real sweep deletes stale folders + empty user_hash dir, keeps dir-mtime=0 fresh folder & empty folder
    removed = si.sweep_stale_staging(vol, dry_run=False, now=now)
    assert removed == dry
    out = capsys.readouterr().out
    assert f"_skills_staging/{user_stale_only}/stg-aaaaaaaaaaaaaaaaaaaaaaaa" in out
    assert f"_skills_staging/{user_mixed}/stg-bbbbbbbbbbbbbbbbbbbbbbbb" in out
    assert "SKILL.md" not in out
    assert not old_a.exists()
    assert not (vol / "_skills_staging" / user_stale_only).exists()
    assert not old_b.exists()
    assert fresh_c.exists()
    assert empty_e.exists()

    # Stat OSError on a folder keeps it safely (fail-safe)
    old_f = vol / "_skills_staging" / user_mixed / "stg-ffffffffffffffffffffffff"
    old_f.mkdir(parents=True)
    f_file = old_f / "SKILL.md"
    f_file.write_text("x", encoding="utf-8")
    os.utime(f_file, (old_ts, old_ts))
    real_lstat = Path.lstat

    def _boom_lstat(self: Path, *args, **kwargs):
        if self == f_file:
            raise OSError("simulated UC stat failure")
        return real_lstat(self, *args, **kwargs)

    monkeypatch.setattr(Path, "lstat", _boom_lstat)
    assert si.sweep_stale_staging(vol, dry_run=False, now=now) == []
    assert old_f.exists()
    monkeypatch.undo()

    # Symlink under _skills_staging is refused
    sym = vol / "_skills_staging" / user_mixed / "stg-dddddddddddddddddddddddd"
    sym.symlink_to(tmp_path)
    with pytest.raises(ValueError, match="symlink"):
        si.sweep_stale_staging(vol, now=now)


def test_s6a_benchmark_jobs_and_terraform_group_permissions_contract():
    jobs = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))["resources"]["jobs"]
    on_change = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "resources" / "on_change.yml").read_text(encoding="utf-8"))["resources"]["jobs"]
    expected_perms = [{"level": "CAN_MANAGE_RUN", "group_name": "cap-benchmark-runners-${var.environment}"}]
    # The app can run six Jobs. The Studio broker gates the known-answer and Harbor launches with
    # bundles.admin.allow_eval_launch, cap_obs.app_actions_v1 and spend ceilings. Every other Job
    # (cap_evals_on_change, retention jobs, anything new) MUST carry no per-Job permissions. cap-ci's CAN_MANAGE and cap-eval's
    # CAN_VIEW come from the bundle's top-level permissions, which every Job gets: a Job that repeated one would make
    # `bundle validate --strict` fail ("'jobs' already has permissions set for ...", release D's plan run).
    top = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "databricks.yml").read_text(encoding="utf-8"))["permissions"]
    assert {"level": "CAN_MANAGE", "service_principal_name": "${var.ci_application_id}"} in top
    assert {"level": "CAN_VIEW", "service_principal_name": "${var.eval_application_id}"} in top
    principals = lambda entries: {(k, v) for e in entries for k, v in e.items() if k != "level"}  # noqa: E731
    allowed_runner_jobs = (
        "cap_benchmark_intake",
        "cap_benchmark_generate",
        "cap_draft_change",
        "cap_harbor_regression",
        "cap_harbor_codex",
        "cap_known_answer",
    )
    assert jobs["cap_known_answer"]["run_as"] == {"service_principal_name": "${var.eval_application_id}"}
    assert not {"schedule", "trigger", "continuous"}.intersection(jobs["cap_known_answer"])
    for key in allowed_runner_jobs:
        assert jobs[key].get("permissions") == expected_perms, key
        assert not principals(jobs[key]["permissions"]) & principals(top), f"{key} repeats a top-level permission's principal"
    for key, spec in {**jobs, **on_change}.items():
        if key not in allowed_runner_jobs:
            assert "permissions" not in spec, f"unexpected per-Job permissions on {key}"

    intake = jobs["cap_benchmark_intake"]
    reg = jobs["cap_harbor_regression"]
    assert intake["name"] == "cap-benchmark-intake"
    assert intake["run_as"] == {"service_principal_name": "${var.eval_application_id}"}
    assert "schedule" not in intake
    assert intake["environments"] == [{"environment_key": "harbor", "spec": reg["environments"][1]["spec"]}]
    [task] = intake["tasks"]
    assert task["max_retries"] == 0 and task["disable_auto_optimization"] is True and task["timeout_seconds"] == 600
    params = task["python_wheel_task"]["parameters"]
    assert params[0] == "evals/harbor/cap_harbor/session_intake.py" and "--ingest" in params
    assert not any("--trial-secret" in p or "--trial-client-id" in p for p in params)
    # Full CLI argparse parity between jobs.yml parameters and session_intake.build_parser().
    parsed = si.build_parser().parse_args(params[1:])
    assert parsed.ingest is True
    assert parsed.volume == "/Volumes/${var.catalog}/cap_evals/benchmark_sessions"
    assert parsed.staging_volume == "/Volumes/${var.catalog}/cap_evals/upload_inbox"
    assert parsed.table == "${var.catalog}.cap_evals.benchmark_examples"
    assert parsed.turns_view == "${var.catalog}.cap_traces.agent_turns"
    assert parsed.session_review_table == "${var.catalog}.cap_evals.session_review"
    declared_params = {p["name"] for p in intake["parameters"]}
    assert declared_params == {"example_id", "source_kind", "label", "source_session_id", "work_type", "suite_goal", "notes", "created_by"}

    bundle = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "databricks.yml").read_text(encoding="utf-8"))
    assert not any("benchmark" in k or "intake" in k for k in (bundle.get("variables") or {}))

    tf = (REPO_ROOT / "infra" / "terraform" / "workspace" / "command_center.tf").read_text(encoding="utf-8")
    assert 'resource "databricks_group" "benchmark_runners"' in tf
    assert 'display_name = "cap-benchmark-runners-${var.environment}"' in tf
    assert 'resource "databricks_group_member" "admin_app_benchmark_runner"' in tf
    assert "benchmark_sessions" not in tf
    assert "upload_inbox" not in tf


def test_session_intake_ingest_wheel_dispatch_without_evals_harbor_on_sys_path(tmp_path, monkeypatch, capsys):
    """Mirrors `cap_kit_evals.run()` for `cap-benchmark-intake` (`--ingest` without `evals/harbor` on `sys.path`)."""
    import runpy
    import sys

    script = REPO_ROOT / "evals" / "harbor" / "cap_harbor" / "session_intake.py"
    vol = tmp_path / "benchmark_sessions"
    stage = vol / "_staging" / "ex-wheel-ingest"
    stage.mkdir(parents=True)
    (stage / "trace.json").write_text(
        json.dumps({"info": {"trace_id": "tr-w"}, "data": {"spans": [{"name": "t", "span_type": "LLM", "inputs": {"prompt": "hi"}, "outputs": {"reply": "ok"}}]}}),
        encoding="utf-8",
    )
    for k in [k for k in sys.modules if k == "cap_harbor" or k.startswith("cap_harbor.")]:
        monkeypatch.delitem(sys.modules, k, raising=False)
    harbor_dir = str((REPO_ROOT / "evals" / "harbor").resolve())
    filtered_path = [p for p in sys.path if Path(p or ".").resolve() != Path(harbor_dir)]
    monkeypatch.setattr(sys, "path", [str(script.parent), *filtered_path])
    monkeypatch.setattr(
        sys,
        "argv",
        [str(script), "--ingest", "--volume", str(vol), "--example-id", "ex-wheel-ingest", "--source-kind", "mlflow", "--label", "good"],
    )
    runpy.run_path(str(script), run_name="__main__")
    summary = json.loads(capsys.readouterr().out)
    assert summary["example_id"] == "ex-wheel-ingest" and not stage.exists()
    assert (vol / "ex-wheel-ingest" / "trajectory.json").is_file()


def test_ingest_example_registers_active_row_in_benchmark_examples_and_rolls_back_on_sql_error(tmp_path, monkeypatch, capsys):
    """`--ingest --table` inserts one active row matching Terraform's 18 columns with `created_by` set, NULL adoption/retention, and rollback on SQL failure."""
    import sys
    import types

    vol = tmp_path / "benchmark_sessions"
    table = "cat.cap_evals.benchmark_examples"
    stage = vol / "_staging" / "ex-reg-01"
    _write_jsonl(stage / "session.jsonl", _synthetic_claude_events())

    spark = _FakeIngestSpark(examples_table=table)
    fake_sql = types.ModuleType("pyspark.sql")
    fake_sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark))
    monkeypatch.setitem(sys.modules, "pyspark", types.ModuleType("pyspark"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql)

    si.main([
        "--ingest",
        f"--volume={vol}",
        f"--table={table}",
        "--example-id=ex-reg-01",
        "--source-kind=claude_code",
        "--label=good",
        "--work-type=bug-fix",
        "--suite-goal=Catch median regressions",
        f"--notes=Synthetic upload with {FAKE_DAPI}",
        "--created-by=admin@example.invalid",
    ])
    stdout = capsys.readouterr().out
    summary = json.loads(stdout)
    assert summary["example_id"] == "ex-reg-01" and summary["step_count"] == 3
    assert FAKE_DAPI not in stdout and "Synthetic upload" not in stdout
    assert spark.conf_calls == [("spark.sql.session.timeZone", "UTC")]
    assert not stage.exists() and (vol / "ex-reg-01" / "trajectory.json").is_file()

    # Exact 1 active row inserted matching Terraform's 18 columns and metadata.json.
    assert len(spark.examples) == 1
    row = spark.examples[0]
    tf = (REPO_ROOT / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    rest = tf[tf.index('resource "databricks_sql_table" "benchmark_examples"'):]
    table_block = rest[:rest.index("\n}\n") + 3]
    tf_cols = re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', table_block)
    assert list(row.keys()) == tf_cols
    meta = json.loads((vol / "ex-reg-01" / "metadata.json").read_text(encoding="utf-8"))
    assert row == meta
    assert row["example_id"] == "ex-reg-01"
    assert row["active"] is True
    assert row["created_by"] == "admin@example.invalid"
    assert row["adopted_at"] is None
    assert row["retention_expires_at"] is None
    assert row["deleted_at"] is None
    assert row["deleted_by"] is None
    assert row["step_count"] == 3
    assert row["trajectory_sha256"] == summary["trajectory_sha256"]
    assert FAKE_DAPI not in row["notes"] and "<redacted>" in row["notes"]

    # Nullable source_session_id (None) uses CAST(NULL AS STRING) without putting None in Spark SQL args.
    si.register_example_row(spark, table, {**row, "example_id": "ex-null-sid", "source_session_id": None})
    assert spark.examples[-1]["example_id"] == "ex-null-sid"
    assert spark.examples[-1]["source_session_id"] is None

    # Duplicate active example_id is refused BEFORE creating volume files, and staging is still cleaned up.
    dup_stage = vol / "_staging" / "ex-reg-01"
    _write_jsonl(dup_stage / "session.jsonl", _synthetic_claude_events())
    with pytest.raises(ValueError, match="already exists"):
        si.ingest_example(
            vol,
            example_id="ex-reg-01",
            source_kind="claude_code",
            label="good",
            created_by="admin@example.invalid",
            spark=spark,
            table=table,
        )
    assert not dup_stage.exists()
    assert len(spark.examples) == 2

    # Invalid table name or missing spark is refused BEFORE touching disk.
    bad_stage = vol / "_staging" / "ex-bad-table"
    _write_jsonl(bad_stage / "session.jsonl", _synthetic_claude_events())
    with pytest.raises(ValueError, match="plain three-part identifier"):
        si.ingest_example(vol, example_id="ex-bad-table", source_kind="claude_code", label="good", spark=spark, table="a.b; DROP TABLE x")
    with pytest.raises(ValueError, match="spark is required"):
        si.ingest_example(vol, example_id="ex-bad-table", source_kind="claude_code", label="good", spark=None, table=table)
    assert not (vol / "ex-bad-table").exists()

    # Transient Delta INSERT failure rolls back `<volume_root>/<example_id>/` and deletes `_staging/<example_id>/`.
    fail_spark = _FakeIngestSpark(examples_table=table, fail_insert=True)
    rb_stage = vol / "_staging" / "ex-rollback"
    _write_jsonl(rb_stage / "session.jsonl", _synthetic_claude_events())
    with pytest.raises(RuntimeError, match="transient Delta INSERT"):
        si.ingest_example(
            vol,
            example_id="ex-rollback",
            source_kind="claude_code",
            label="good",
            created_by="admin@example.invalid",
            spark=fail_spark,
            table=table,
        )
    assert not (vol / "ex-rollback").exists(), "volume dir must be removed when Delta registration fails"
    assert not rb_stage.exists()
    assert fail_spark.examples == []

    # Pre-existing orphan volume directory (no row in benchmark_examples, e.g. s6b_proof_syn_01 from Release G) is
    # refused with a clear message, never overwritten or deleted by rollback, inserts 0 rows, and cleans _staging/.
    orphan_dir = vol / "ex-orphan-on-disk"
    orphan_dir.mkdir(parents=True)
    (orphan_dir / "trajectory.json").write_text('{"sentinel": "keep-untouched"}\n', encoding="utf-8")
    orphan_stage = vol / "_staging" / "ex-orphan-on-disk"
    _write_jsonl(orphan_stage / "session.jsonl", _synthetic_claude_events())
    orphan_spark = _FakeIngestSpark(examples_table=table)
    with pytest.raises(FileExistsError, match="refusing to overwrite"):
        si.ingest_example(
            vol,
            example_id="ex-orphan-on-disk",
            source_kind="claude_code",
            label="good",
            created_by="admin@example.invalid",
            spark=orphan_spark,
            table=table,
        )
    assert (orphan_dir / "trajectory.json").read_text(encoding="utf-8") == '{"sentinel": "keep-untouched"}\n'
    assert orphan_spark.examples == []
    assert not orphan_stage.exists()


def test_w7_sweep_keeps_folder_when_one_file_lstat_raises(tmp_path, monkeypatch):
    """Family C W7 fold-in: if lstat() fails on ANY single file inside a multi-file staging folder,
    _newest_regular_file_mtime must return None and sweep_stale_staging must KEEP the folder
    (never skip the unreadable file and delete based on another old sibling file)."""
    import os

    vol = tmp_path / "benchmark_sessions"
    stale_dir = vol / "_staging" / "ex-partial-lstat-err"
    stale_dir.mkdir(parents=True)
    old_file = stale_dir / "a_old.json"
    bad_file = stale_dir / "b_unreadable.json"
    old_file.write_text('{"ok": true}\n', encoding="utf-8")
    bad_file.write_text('{"ok": true}\n', encoding="utf-8")

    # Backdate both files so the folder would be swept if bad_file's lstat error were skipped.
    old_ts = 1_700_000_000.0
    os.utime(old_file, (old_ts, old_ts))
    os.utime(bad_file, (old_ts, old_ts))

    real_lstat = Path.lstat

    def failing_lstat(self: Path):
        if self.name == "b_unreadable.json":
            raise PermissionError("simulated lstat failure")
        return real_lstat(self)

    monkeypatch.setattr(Path, "lstat", failing_lstat)

    assert si._newest_regular_file_mtime(stale_dir) is None
    now = datetime.fromtimestamp(old_ts + 48 * 3600, tz=timezone.utc)
    removed = si.sweep_stale_staging(vol, max_age_hours=24, now=now)
    assert removed == []
    assert stale_dir.exists() and old_file.exists() and bad_file.exists()


def test_mark_examples_adopted_in_table_sets_30d_clock_once_and_retention_purges_without_touching_suite_tasks(tmp_path: Path) -> None:
    """Fix 3: wiring mark_adopted into adoption starts the 30-day retention clock on active rows (idempotent on
    re-adoption), causes purge_table_expired to delete the example's volume folder and clear notes/source_session_id
    while keeping suite_goal/created_by, and NEVER touches adopted suite task files."""
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    suite_task_file = tmp_path / "inputs" / "evals" / "harbor" / "tasks" / "custom" / "kept-task" / "task.toml"
    suite_task_file.parent.mkdir(parents=True)
    suite_task_file.write_text('schema_version = "1.4"\n', encoding="utf-8")

    t0 = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)
    traj_base = {
        "schema_version": "ATIF-v1.7",
        "session_id": "s-1",
        "agent": {"name": "claude-code", "version": "1.0.0"},
        "steps": [{"step_id": 1, "source": "user", "message": "fix the bug"}],
    }
    ex1 = si.save_example(
        vol, "ex-ret-1", traj_base,
        source_kind="claude_code", label="good", source_session_id="sess-secret-1",
        suite_goal="keep this goal", notes="clear this note", created_by="admin@example.invalid", now=t0,
    )
    ex2 = si.save_example(
        vol, "ex-ret-2", {**traj_base, "session_id": "s-2"},
        source_kind="claude_code", label="bad", source_session_id="sess-secret-2",
        suite_goal="keep goal 2", notes="clear note 2", created_by="admin@example.invalid", now=t0,
    )
    table = "cat.cap_evals.benchmark_examples"

    class _AdoptRetentionSpark:
        def __init__(self, rows: list[dict]):
            self.rows = {r["example_id"]: dict(r) for r in rows}
            self.catalog = type("Cat", (), {"tableExists": lambda _s, name: name == table})()
            self.queries: list[str] = []

        def sql(self, query: str, args: dict | None = None):
            self.queries.append(query)
            a = args or {}
            if query.startswith("SELECT example_id, active, adopted_at, retention_expires_at"):
                row = self.rows.get(a["example_id"])
                out = [row] if (row and row.get("active") is True) else []
                return type("DF", (), {"collect": lambda _s: out})()
            if query.startswith("UPDATE") and "SET adopted_at" in query:
                row = self.rows.get(a["example_id"])
                if row and row.get("active") is True and row.get("retention_expires_at") is None:
                    row["adopted_at"] = a["adopted_at"]
                    row["retention_expires_at"] = a["retention_expires_at"]
                return type("DF", (), {"collect": lambda _s: []})()
            if query.startswith("SELECT example_id, active, retention_expires_at"):
                cutoff = si._parse_dt(a["cutoff"])
                out = [
                    r for r in self.rows.values()
                    if r.get("active") is True
                    and (exp := si._parse_dt(r.get("retention_expires_at"))) is not None
                    and cutoff is not None
                    and exp <= cutoff
                ]
                return type("DF", (), {"collect": lambda _s: out})()
            if query.startswith("UPDATE") and "SET active = false" in query:
                row = self.rows.get(a["example_id"])
                if row and row.get("active") is True:
                    row["active"] = False
                    row["notes"] = None
                    row["source_session_id"] = None
                    row["deleted_at"] = a["deleted_at"]
                    row["deleted_by"] = a["deleted_by"]
                return type("DF", (), {"collect": lambda _s: []})()
            raise AssertionError(f"unexpected SQL: {query}")

    spark = _AdoptRetentionSpark([ex1, ex2])
    t_adopt = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
    marked = si.mark_examples_adopted_in_table(spark, table, ["ex-ret-1", "ex-ret-2"], volume_root=vol, now=t_adopt)
    assert marked == ["ex-ret-1", "ex-ret-2"]
    expected_exp = (t_adopt + timedelta(days=si.RETENTION_DAYS)).isoformat()
    for eid in ("ex-ret-1", "ex-ret-2"):
        assert spark.rows[eid]["adopted_at"] == t_adopt.isoformat()
        assert spark.rows[eid]["retention_expires_at"] == expected_exp
        meta = json.loads((vol / eid / "metadata.json").read_text(encoding="utf-8"))
        assert meta["adopted_at"] == t_adopt.isoformat()
        assert meta["retention_expires_at"] == expected_exp

    # Re-adopting later must NOT extend/overwrite the original 30-day retention clock.
    t_later = t_adopt + timedelta(days=10)
    marked_again = si.mark_examples_adopted_in_table(spark, table, ["ex-ret-1"], volume_root=vol, now=t_later)
    assert marked_again == []
    assert spark.rows["ex-ret-1"]["retention_expires_at"] == expected_exp

    # Before 30 days -> nothing purged; at 30 days -> both purged, fields cleared/kept accurately, suite task untouched.
    assert si.purge_table_expired(spark, vol, table, now=t_adopt + timedelta(days=29)) == []
    purged = si.purge_table_expired(spark, vol, table, now=t_adopt + timedelta(days=30))
    assert purged == ["ex-ret-1", "ex-ret-2"]
    for eid in ("ex-ret-1", "ex-ret-2"):
        assert not (vol / eid).exists()
        row = spark.rows[eid]
        assert row["active"] is False
        assert row["notes"] is None
        assert row["source_session_id"] is None
        assert row["deleted_by"] == "retention"
        assert row["suite_goal"] != ""
        assert row["created_by"] == "admin@example.invalid"
    assert suite_task_file.is_file()


def test_upload_inbox_separate_staging_volume_ingest_and_retention_sweep(tmp_path):
    """Ingest reads & deletes _staging/ from upload_inbox and writes ATIF to benchmark_sessions;
    retention sweeps _staging/, _skills_staging/, and _tasks_staging/ in upload_inbox only."""
    import os

    sessions_vol = tmp_path / "benchmark_sessions"
    inbox_vol = tmp_path / "upload_inbox"
    sessions_vol.mkdir()
    inbox_vol.mkdir()

    # Stage a file ONLY in inbox_vol/_staging/ex-inbox-1 (and put a decoy in sessions_vol/_staging/ex-inbox-1
    # with different content to prove ingest strictly reads staging_volume when passed).
    inbox_stage = inbox_vol / "_staging" / "ex-inbox-1"
    inbox_stage.mkdir(parents=True)
    (inbox_stage / "trace.json").write_text(
        json.dumps({"info": {"trace_id": "tr-inbox"}, "data": {"spans": [{"name": "t", "span_type": "LLM", "inputs": {"prompt": "from inbox"}, "outputs": {"reply": "ok"}}]}}),
        encoding="utf-8",
    )
    decoy_stage = sessions_vol / "_staging" / "ex-inbox-1"
    decoy_stage.mkdir(parents=True)
    (decoy_stage / "trace.json").write_text("{not valid json", encoding="utf-8")

    summary = si.ingest_example(
        sessions_vol,
        staging_volume=inbox_vol,
        example_id="ex-inbox-1",
        source_kind="mlflow",
        label="good",
    )
    assert summary["example_id"] == "ex-inbox-1"
    assert not inbox_stage.exists()
    assert decoy_stage.exists()  # sessions_vol/_staging untouched
    stored = json.loads((sessions_vol / "ex-inbox-1" / "trajectory.json").read_text(encoding="utf-8"))
    assert "from inbox" in json.dumps(stored)

    # Retention sweep on inbox_vol cleans stale _staging/, _skills_staging/, and _tasks_staging/
    now = datetime(2026, 12, 8, 17, 0, tzinfo=timezone.utc)
    old_ts = (now - timedelta(hours=30)).timestamp()
    fresh_ts = (now - timedelta(hours=2)).timestamp()
    uh = "0123456789abcdef"
    stale_task = inbox_vol / "_tasks_staging" / uh / "stg-111111111111111111111111"
    fresh_task = inbox_vol / "_tasks_staging" / uh / "stg-222222222222222222222222"
    stale_skill = inbox_vol / "_skills_staging" / uh / "stg-333333333333333333333333"
    stale_sess = inbox_vol / "_staging" / "ex-stale-inbox"
    for d, ts in ((stale_task, old_ts), (fresh_task, fresh_ts), (stale_skill, old_ts), (stale_sess, old_ts)):
        d.mkdir(parents=True)
        f = d / "file.txt"
        f.write_text("x", encoding="utf-8")
        os.utime(f, (ts, ts))

    removed = si.sweep_stale_staging(inbox_vol, dry_run=False, now=now)
    assert removed == [
        "ex-stale-inbox",
        f"_skills_staging/{uh}/stg-333333333333333333333333",
        f"_tasks_staging/{uh}/stg-111111111111111111111111",
    ]
    assert not stale_task.exists()
    assert not stale_skill.exists()
    assert not stale_sess.exists()
    assert fresh_task.exists()

    # Symlink under _tasks_staging is refused
    sym_task = inbox_vol / "_tasks_staging" / uh / "stg-444444444444444444444444"
    sym_task.symlink_to(tmp_path)
    with pytest.raises(ValueError, match="symlink"):
        si.sweep_stale_staging(inbox_vol, now=now)


def test_upload_inbox_deploy_order_is_safe_on_upgrade():
    """Pin cap-deploy's real stage order: core (creates upload_inbox) -> admin (files) -> terraform (grants)
    -> telemetry -> evals (Jobs --staging-volume) -> install_record -> admin_code (new app code)."""
    deploy_src = (REPO_ROOT / "ops" / "cap_kit_ops" / "deploy.py").read_text(encoding="utf-8")
    assert 'STAGES = ["core", "admin", "terraform", "telemetry", "evals"]' in deploy_src
    # admin_code step runs after all STAGES + install_record, so volume & grants & Job flags exist before new app code serves traffic.
    assert "def admin_code(" in deploy_src and "admin_code_step(" in deploy_src
