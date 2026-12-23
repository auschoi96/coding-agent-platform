"""Offline tests for session review rules, sampling, transcripts, records and Job initialization."""

import json
import sys
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

import pytest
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


class _Expr:
    """A column expression that evaluates on a dict row, so the population filter the Job builds is tested on the same code path."""

    def __init__(self, fn):
        self.fn = fn

    def __eq__(self, other):
        return _Expr(lambda row: self.fn(row) == other)

    def __ge__(self, other):
        return _Expr(lambda row: self.fn(row) >= other)

    def __lt__(self, other):
        return _Expr(lambda row: self.fn(row) < other)

    def __and__(self, other):
        return _Expr(lambda row: self.fn(row) and other.fn(row))

    def isNotNull(self):
        return _Expr(lambda row: self.fn(row) is not None)


class _RowF:
    @staticmethod
    def col(name):
        return _Expr(lambda row: row[name])


@pytest.fixture
def review_job(monkeypatch):
    sql = Mock()
    sql.functions.col.side_effect = _RowF.col
    spark = sql.SparkSession.builder.getOrCreate.return_value
    spark.catalog.tableExists.return_value = True
    mlflow = Mock()
    mlflow.set_experiment.return_value.experiment_id = "exp"
    review = Mock()
    monkeypatch.setitem(sys.modules, "pyspark", Mock(sql=sql))
    monkeypatch.setitem(sys.modules, "pyspark.sql", sql)
    monkeypatch.setitem(sys.modules, "mlflow", mlflow)
    monkeypatch.setitem(sys.modules, "cap_harbor.review", review)
    monkeypatch.setattr(sys, "path", sys.path.copy())
    monkeypatch.setattr(sys, "argv", [
        "session_review.py", "--code-dir", "evals/harbor", "--sessions-view", "sessions", "--turns-view", "turns",
        "--dataset", "reviews", "--experiment", "evals", "--reviewers", "reviewer@example.invalid",
    ])
    return spark, review


@pytest.mark.parametrize("mode", ["online", "value_sample"])
def test_empty_window_skips_history_but_initializes_dataset_and_queue(review_job, mode, capsys):
    spark, review = review_job
    if mode == "value_sample":
        sys.argv.extend(["--mode", mode, "--value-sample-size", "1", "--seed", "seed", "--suite-name", "suite",
                         "--start", "2025-01-01T00:00:00Z", "--end", "2025-01-02T00:00:00Z"])
    spark.table.return_value.where.return_value.collect.return_value = []
    spark.table.return_value.select.return_value.where.return_value.collect.side_effect = AssertionError("unexpected history read")
    sr.main()

    spark.table.assert_called_once_with("sessions")
    spark.catalog.tableExists.assert_not_called()
    if mode == "online":
        assert "review history skipped" in capsys.readouterr().out
    reviewers = ["reviewer@example.invalid"]
    review.dataset_for.assert_called_once_with("reviews", "exp", spark, reviewers)
    questions = sr.QUESTIONS if mode == "online" else sr.VALUE_SAMPLE_QUESTIONS
    review.queue_for.assert_called_once_with("exp", reviewers, name=sr.QUEUE, questions=questions)
    review.enqueue.assert_not_called()
    review.dataset_for.return_value.merge_records.assert_not_called()


def test_nonempty_window_still_requires_readable_history_before_queueing(review_job):
    spark, review = review_job
    row = Mock()
    row.asDict.return_value = sess(1, looped=True)
    spark.table.return_value.where.return_value.collect.return_value = [row]
    spark.table.return_value.select.return_value.where.return_value.collect.side_effect = OSError("history unavailable")
    with pytest.raises(OSError, match="history unavailable"):
        sr.main()
    review.enqueue.assert_not_called()


def test_online_preview_still_excludes_reviewed_sessions(review_job, capsys):
    spark, review = review_job
    sys.argv.append("--print")
    rows = [Mock(), Mock()]
    for i, row in enumerate(rows):
        row.asDict.return_value = sess(i, looped=True)
    spark.table.return_value.where.return_value.collect.return_value = rows
    spark.table.return_value.select.return_value.where.return_value.collect.return_value = [Mock(sid="s00", expectations="{}")]
    sr.main()
    picked = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    assert [s["session_id"] for s in picked] == ["s01"]
    review.dataset_for.assert_not_called()
    review.queue_for.assert_not_called()


def _at(hour: float) -> datetime:
    return datetime(2026, 12, 1, tzinfo=timezone.utc) + timedelta(hours=hour)


def test_wp06_value_sample_frame_is_the_first_request_so_a_session_still_active_stays_in_frame_and_digest():
    """A session whose first request is in the window stays in the frame and the population digest when it is still active after `end`
    (its last_request_at moves past the window). On last_request_at it would drop out of a later re-read."""
    start, end = _at(0), _at(10)
    rows = [
        {"client_session_id": "a", "requester_type": "USER", "started_at": _at(2), "last_request_at": _at(3)},
        {"client_session_id": "b", "requester_type": "USER", "started_at": _at(9), "last_request_at": _at(11)},
        {"client_session_id": "c", "requester_type": "USER", "started_at": _at(10), "last_request_at": _at(12)},
        {"client_session_id": "d", "requester_type": "USER", "started_at": _at(-1), "last_request_at": _at(5)},
        {"client_session_id": "e", "requester_type": "SERVICE", "started_at": _at(4), "last_request_at": _at(4)},
    ]
    frame = [r for r in rows if sr.population_condition(_RowF, start, end).fn(r)]
    assert [r["client_session_id"] for r in frame] == ["a", "b"]
    digest = sr.eligible_population_digest(frame)

    # b keeps going after the window ends: a re-read with its last request moved sees the same population.
    later = [dict(r, last_request_at=_at(23)) if r["client_session_id"] == "b" else r for r in rows]
    reread = [r for r in later if sr.population_condition(_RowF, start, end).fn(r)]
    assert [r["client_session_id"] for r in reread] == ["a", "b"]
    assert sr.eligible_population_digest(reread) == digest

    # The rolling last_request_at frame the online review uses would have lost b on the re-read.
    on_last_request = [r for r in later if start <= r["last_request_at"] < end]
    assert sr.eligible_population_digest(on_last_request) != digest


def test_wp06_draw_row_records_the_explicit_window_bounds():
    row = sr.draw_log_row(
        draw_id="j:t", suite_name="s", seed="seed", requested_n=3, eligible_n=9, eligible_population_digest="a" * 64, sampled_n=3,
        window_start="2026-12-01T00:00:00Z", window_end="2026-12-02T00:00:00Z",
    )
    assert row["window_start"] == "2026-12-01T00:00:00Z" and row["window_end"] == "2026-12-02T00:00:00Z"
    # The table must have the columns first (eval_results.tf): the writer refuses a row with keys the live table doesn't have.
    old_fields = [k for k in row if k not in ("window_start", "window_end")]
    with pytest.raises(RuntimeError, match="window_start"):
        sr.validate_draw_row(row, old_fields, "cap_evals.value_sample_draws")
    sr.validate_draw_row(row, list(row), "cap_evals.value_sample_draws")


def test_wp06_value_sample_window_must_have_settled_before_the_draw():
    now = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
    with pytest.raises(ValueError, match="at least 60 minutes in the past"):
        sr.resolve_sample_window(
            mode="value_sample", start_raw="2026-12-01T00:00:00Z", end_raw="2026-12-04T11:30:00Z", now=now
        )
    start, end, hours = sr.resolve_sample_window(
        mode="value_sample", start_raw="2026-12-01T00:00:00Z", end_raw="2026-12-04T10:59:00Z", now=now
    )
    assert sr.format_utc_timestamp(end) == "2026-12-04T10:59:00Z" and hours == 82 + 59 / 60
    # Online keeps its own rule: an explicit online window isn't held to the value sample's settle time.
    sr.resolve_sample_window(mode="online", start_raw="2026-12-01T00:00:00Z", end_raw="2026-12-04T11:30:00Z", now=now)

