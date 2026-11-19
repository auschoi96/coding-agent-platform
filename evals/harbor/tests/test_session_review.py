"""cap_harbor/session_review.py, the online review Job's pure parts: the flag rules, the seeded pick, the transcript (order, cut, redaction)
and the record, on synthetic sessions."""

import json
from datetime import datetime, timezone

from cap_harbor import session_review as sr

T0 = datetime(2026, 1, 1, 1, tzinfo=timezone.utc)


def sess(i, **kw):
    base = dict(client_session_id=f"s{i:02d}", coding_agent="codex", agent_version="0.0.0", requester="dev@example.com",
                requester_type="USER", started_at=T0, last_request_at=T0.replace(hour=2), requests=17, model_errors=0, tool_calls=16,
                tool_results=16, tool_errors=0, tool_denials=0, sensitive_calls=0, max_repeated_calls=1, looped=False,
                touched_credentials=False, mcp_calls=0, skills=[], tools=["exec_command"], models=["model-a"], truncated_requests=0)
    return {**base, **kw}


def test_rules():
    assert sr.reasons(sess(1, tool_hallucinations=2)) == ["tool_hallucinations"]
    assert sr.reasons(sess(1, tool_hallucinations=0)) == []
    assert sr.reasons(sess(1)) == []
    assert sr.reasons(sess(1, touched_credentials=True, sensitive_calls=2)) == ["touched_credentials"]
    assert sr.reasons(sess(1, looped=True)) == ["looped"]
    assert sr.reasons(sess(1, tool_denials=1)) == ["tool_denials"]
    assert sr.reasons(sess(1, tool_results=10, tool_errors=3)) == ["tool_errors"]
    assert sr.reasons(sess(1, tool_results=10, tool_errors=2)) == []
    assert sr.reasons(sess(1, tool_results=4, tool_errors=4)) == []
    assert sr.reasons(sess(1, tool_results=0, tool_errors=0)) == []
    assert sr.reasons(sess(1, tool_results=None, tool_errors=None, tool_denials=None)) == []
    assert sr.reasons(sess(1, touched_credentials=True, looped=True, tool_denials=2)) == ["touched_credentials", "looped", "tool_denials"]


def ids(picked):
    return [s["client_session_id"] for s, _ in picked]


def test_pick_flags_first_then_a_seeded_sample():
    pool = [sess(i) for i in range(20)] + [sess(90, looped=True), sess(91, touched_credentials=True)]
    a = sr.pick(pool, 5, "job-1")
    assert ids(a)[:2] == ["s90", "s91"] and all(w == ["sampled"] for _, w in a[2:]) and len(a) == 7
    assert a == sr.pick(pool, 5, "job-1")
    assert set(ids(sr.pick(list(reversed(pool)), 5, "job-1")[2:])) == set(ids(a[2:]))
    assert len(sr.pick(pool[:3], 5, "x")) == 3 and sr.pick([], 5, "x") == []
    again = sr.pick(pool, 5, "job-2", reviewed=frozenset({"s90", *ids(a[2:])}))
    assert [s["client_session_id"] for s, w in again if w != ["sampled"]] == ["s91"]
    assert not set(ids(again)) & set(ids(a[2:])) and len(again) == 6


def turn(k, **kw):
    return {"time": T0.replace(minute=k), "prompt": None, "tool_calls": [], "tool_results": [], "reply": None, **kw}


TURNS = [turn(2, reply="done"), turn(0, prompt="fix the bug " + "x" * 3000),
         turn(1, tool_calls=[{"name": "exec_command",
                              "arguments": '{"cmd":"curl -H \'Authorization: Bearer dkea0123456789abcdef0123\' https://e.x"}'}],
              tool_results=[{"error": True, "denied": False, "response": "Process exited with code 1"}])]


def test_transcript_orders_cuts_and_redacts():
    tr = sr.transcript(TURNS, 40, 100)
    assert [x["time"] for x in tr] == sorted(x["time"] for x in tr)
    assert tr[0]["prompt"].startswith("fix the bug") and len(tr[0]["prompt"]) == 100
    assert "dkea" not in json.dumps(tr) and "<redacted>" in json.dumps(tr)
    assert tr[1]["tool_results"][0] == {"error": True, "denied": False, "response": "Process exited with code 1"}
    assert sr.transcript([], 40, 50) == []


def test_transcript_keeps_head_and_tail_of_long_sessions():
    long = sr.transcript([turn(k % 60, reply=str(k)) for k in range(55)], 40, 50)
    assert len(long) == 41 and long[10] == {"skipped_turns": 15}
    short = sr.transcript([turn(k, reply=str(k)) for k in range(20)], 10, 50)
    assert len(short) == 11 and short[10] == {"skipped_turns": 10} and short[9]["reply"] == "9"
    tiny = sr.transcript([turn(k, reply=str(k)) for k in range(20)], 3, 50)
    assert len(tiny) == 4 and [t.get("reply") for t in tiny[:3]] == ["0", "1", "2"] and tiny[3] == {"skipped_turns": 17}


def test_record_shape():
    rec = sr.record(sess(91, touched_credentials=True), ["touched_credentials"], TURNS, 40, 100)
    assert set(rec["inputs"]) == {"session_id", "harness", "agent_version", "requester", "started_at", "last_request_at", "reasons",
                                  "signals", "transcript"}
    assert rec["inputs"]["session_id"] == "s91" and json.loads(json.dumps(rec)) == rec
