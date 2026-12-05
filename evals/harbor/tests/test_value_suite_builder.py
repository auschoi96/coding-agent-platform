"""E7 (Value-Suite Builder): pinning tests for uniform random session sampling (ignoring flags),
append-only value_sample_draws logging & TF schema parity, rank-order adoption (never first-to-finish),
one-task-per-session & near-duplicate drop, full attrition manifest, planner margin, and gate.load_profile."""

from __future__ import annotations

import json
import re
from pathlib import Path

import gate
import pytest
import yaml
from cap_harbor import plain_yaml, session_intake, session_review
from conftest import REPO


def _fake_session(sid: str, *, flagged: bool = False) -> dict:
    return {
        "client_session_id": sid,
        "coding_agent": "claude-code",
        "agent_version": "2.1.312",
        "requester": "dev@example.invalid",
        "started_at": "2026-12-03T00:00:00Z",
        "last_request_at": "2026-12-03T01:00:00Z",
        "touched_credentials": flagged,
        "looped": False,
        "tool_denials": 0,
        "tool_hallucinations": 0,
        "tool_results": 10,
        "tool_errors": 0,
    }


def _review_rec(sid: str, rank: int, ans: str | None, prompt: str, *, reasons: list[str] | None = None) -> dict:
    rec = session_review.record(
        _fake_session(sid),
        reasons if reasons is not None else ["value_sample"],
        [{"time": "2026-12-03T00:01:00Z", "prompt": prompt, "tool_calls": [], "tool_results": [], "reply": "done"}],
        max_turns=10,
        limit=500,
        sample_seed="seed-2026-12-03",
        sample_rank=rank,
        suite_name="org-value",
    )
    rec["expectations"] = {"offline_testable": ans} if ans is not None else {}
    return rec


def test_e7_pick_value_sample_is_uniform_ignoring_flags_and_reuses_existing_labels():
    """S1: value_sample draws uniformly WITHOUT replacement over ALL eligible USER sessions (reviewed or not),
    so flagged + already-reviewed sessions are never under-sampled. Existing offline_testable labels are reused
    as label_source='existing' (not re-queued); existing records lacking offline_testable are queued again."""
    sessions = [_fake_session(f"flag-{i:03d}", flagged=True) for i in range(50)] + [
        _fake_session(f"clean-{i:03d}", flagged=False) for i in range(50)
    ]
    # Mark ALL 50 flagged sessions as previously reviewed: half with offline_testable='yes', half lacking it.
    existing_labels = {f"flag-{i:03d}": "yes" for i in range(25)}
    # Sessions flag-025..flag-049 were reviewed in online mode with only session_outcome (no offline_testable -> absent from existing_labels).
    p1 = session_review.pick_value_sample(sessions, sample=20, seed="pre-reg-seed-1", existing_labels=existing_labels)
    p2 = session_review.pick_value_sample(sessions, sample=20, seed="pre-reg-seed-1", existing_labels=existing_labels)
    assert [(s["client_session_id"], r, src) for s, _, r, src in p1] == [
        (s["client_session_id"], r, src) for s, _, r, src in p2
    ]
    assert [r for _, _, r, _ in p1] == list(range(20))
    assert all(why == ["value_sample"] for _, why, _, _ in p1)
    # In online mode, all 50 flagged sessions would always be picked; if reviewed were dropped, 0 of the 25 labelled
    # flagged sessions could ever be drawn. Uniform draw across all 100 picks both flagged and clean sessions, and
    # reuses existing offline_testable labels without re-queuing.
    flagged_picked = [s["client_session_id"] for s, _, _, _ in p1 if s["touched_credentials"]]
    assert 3 <= len(flagged_picked) <= 17
    for s, _, _, src in p1:
        sid = s["client_session_id"]
        if sid in existing_labels:
            assert src == "existing"
        else:
            assert src == "queued"
    assert any(src == "existing" for _, _, _, src in p1)
    # Existing record with non-offline_testable / invalid value is queued again.
    p_missing = session_review.pick_value_sample(
        [_fake_session("flag-001", flagged=True)], sample=1, seed="s1", existing_labels={"flag-001": ""}
    )
    assert p_missing[0][3] == "queued"

    with pytest.raises(ValueError, match="pre-registered seed"):
        session_review.pick_value_sample(sessions, sample=5, seed="   ")


def test_e7_value_sample_draws_row_matches_terraform_schema_and_refuses_unknown_keys():
    """S3 & Minor: draw_id uses job/task run IDs, eligible_population_digest is sha256 of sorted eligible IDs,
    draw_log_row matches eval_results.tf exactly, and validate_draw_row refuses unknown columns."""
    import hashlib

    sessions = [_fake_session("s-b"), _fake_session("s-a")]
    pop_digest = session_review.eligible_population_digest(sessions)
    assert pop_digest == hashlib.sha256(b"s-a\ns-b").hexdigest()
    assert session_review.make_draw_id("111", "222") == "111:222"
    assert session_review.make_draw_id("", "") != session_review.make_draw_id("", "")

    row = session_review.draw_log_row(
        draw_id=session_review.make_draw_id("111", "222"),
        suite_name="org-value",
        seed="a" * 64,
        requested_n=40,
        eligible_n=120,
        eligible_population_digest=pop_digest,
        sampled_n=2,
        drawn_session_ids=["s-b", "s-a"],
        actor="admin@example.invalid",
        pre_registration_digest="a" * 64,
        window_hours=72.0,
    )
    tf_text = (REPO / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    block = re.search(r'resource "databricks_sql_table" "value_sample_draws" \{(.*?)\n\}', tf_text, re.S)
    assert block is not None
    assert '"delta.appendOnly" = "true"' in block.group(1)
    tf_cols = set(re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', block.group(1)))
    assert set(row.keys()) == tf_cols

    # validate_draw_row passes on exact schema and refuses any unknown key.
    session_review.validate_draw_row(row, tf_cols, "cat.cap_evals.value_sample_draws")
    with pytest.raises(RuntimeError, match="has no column for \\['rogue_col'\\]"):
        session_review.validate_draw_row({**row, "rogue_col": 1}, tf_cols, "cat.cap_evals.value_sample_draws")


def test_e7_export_value_sample_rank_order_dedup_full_exit_manifest_and_redraw_warning():
    """S2: export_value_sample derives draw_count strictly from value_sample_draws (no caller override),
    adopts strictly by ascending sample_rank, enforces 1 task/session, drops near-duplicate prompts keeping
    lower rank, records all exit counters + eligible_population_digest, and flags draw_count > 1."""
    # Deliberately supply records OUT OF RANK ORDER to prove rank-order sorting.
    records = [
        _review_rec("s-rank-5", 5, "yes", "Write a binary search utility for sorted timestamps in python"),
        _review_rec("s-rank-1", 1, "no", "Deploy to production AWS cluster right now"),
        _review_rec("s-rank-0", 0, "yes", "Fix the CSV parser escaping bug when quotes appear in middle of field"),
        _review_rec("s-rank-2", 2, "yes", "Fix the CSV parser escaping bug when quotes appear in middle of field please"),  # near-dup of rank 0
        _review_rec("s-rank-0", 9, "yes", "Duplicate session_id must be dropped"),
        _review_rec("s-rank-3", 3, "unsure", "Help debug flaky integration test"),
        _review_rec("s-rank-4", 4, "yes", "Add sliding window rate limiter to middleware handler"),
        _review_rec("s-rank-6", 6, "yes", "Implement SQLite connection pool retry with backoff"),
        _review_rec("s-rank-7", 7, "yes", "Refactor markdown table renderer to support alignment"),
        _review_rec("s-online", 0, "yes", "Not a value sample record", reasons=["sampled"]),
    ]
    # Note: generation_outcomes has s-rank-5, s-rank-6, s-rank-7 passing; rank 4 fails E2, rank 6 fails proof.
    # With target_n = 2, rank 0 and rank 5 MUST be adopted (NOT rank 7 ahead of rank 0!).
    outcomes = {
        "s-rank-7": "passed",
        "s-rank-5": "passed",
        "s-rank-4": "E2_fail",
        "s-rank-6": "proof_fail",
        "s-rank-0": "passed",
    }
    draws = [
        {
            "draw_id": "10:1",
            "suite_name": "org-value",
            "seed": "seed-old",
            "eligible_n": 95,
            "eligible_population_digest": "1" * 64,
            "drawn_at": "2026-12-01T00:00:00Z",
        },
        {
            "draw_id": "11:1",
            "suite_name": "org-value",
            "seed": "seed-2026-12-03",
            "eligible_n": 100,
            "eligible_population_digest": "2" * 64,
            "drawn_at": "2026-12-03T00:00:00Z",
        },
    ]
    res = session_intake.export_value_sample(
        records,
        suite_name="org-value",
        target_n=2,
        draw_rows=draws,
        generation_outcomes=outcomes,
    )
    m = res["sample_manifest"]
    assert m["selection_rule"] == "uniform_without_replacement_by_rank"
    assert m["draw_count"] == 2 and m["draw_warning"] is True
    assert m["eligible_n"] == 100
    assert m["eligible_population_digest"] == "2" * 64
    assert m["sampled"] == 8  # s-online excluded; duplicate s-rank-0 counted separately
    assert m["duplicate_session_dropped"] == 1
    assert m["reviewed"] == 8
    assert (m["yes"], m["no"], m["unsure"]) == (6, 1, 1)
    assert m["near_duplicate_dropped"] == 1
    assert m["generated"] == 5
    assert m["E2_fail"] == 1
    assert m["proof_fail"] == 1
    assert m["adopted"] == 2
    assert m["adopted_session_ids"] == ["s-rank-0", "s-rank-5"]

    # Missing draw_rows for the suite fails closed (never defaults to draw_count=1).
    with pytest.raises(ValueError, match="no value_sample_draws rows"):
        session_intake.export_value_sample(records, suite_name="unknown-suite", target_n=2, draw_rows=draws)


def test_e7_value_suite_profile_uses_planner_margin_and_loads_via_gate(tmp_path: Path):
    """Profile takes margin + rationale from E6 planner (never hard-coded 0.10) and passes gate.load_profile."""
    manifest = {
        "seed": "seed-2026-12-03",
        "draw_count": 1,
        "draw_warning": False,
        "selection_rule": "uniform_without_replacement_by_rank",
        "sampled": 40,
        "adopted": 28,
    }
    prof = session_intake.build_value_suite_profile(
        margin=0.07,
        margin_rationale="Planner-registered 7-point bound for Q4 rollout.",
        target_gain=0.04,
        power=0.80,
        pre_registration_digest="b" * 64,
        sample_manifest=manifest,
        guard_anchors=[],
    )
    rendered = yaml.safe_dump(prof, sort_keys=False)
    assert plain_yaml.problems(rendered) == []
    p = tmp_path / "org-value.profile.yaml"
    p.write_text(rendered, encoding="utf-8")
    loaded = gate.load_profile(p)
    assert loaded["suite_role"] == "value"
    assert loaded["anchors"] == []
    assert loaded["margin"] == 0.07
    assert loaded["margin_rationale"] == "Planner-registered 7-point bound for Q4 rollout."
    assert loaded["sample_manifest"]["seed"] == "seed-2026-12-03"

    # Empty margin_rationale refused.
    with pytest.raises(ValueError, match="margin_rationale"):
        session_intake.build_value_suite_profile(
            margin=0.07,
            margin_rationale="  ",
            target_gain=0.04,
            power=0.80,
            pre_registration_digest="b" * 64,
            sample_manifest=manifest,
        )


def test_e7_value_export_mode_rank_order_refuses_unlabelled_and_writes_manifest(tmp_path: Path):
    """E7 step 4a: cap-session-review --mode value_export refuses while drawn sessions are unlabelled,
    exports strictly in sample_rank order once labelled, writes ranked_manifest.json + sample_manifest + draw_warning,
    and is wired in jobs.yml cap_session_review."""
    import json

    from conftest import REPO

    # 1. jobs.yml cap_session_review wires mode, target_n, suite_name, job/task run IDs, and --export-volume benchmark_sessions.
    jobs_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    sr_job = jobs_doc["resources"]["jobs"]["cap_session_review"]
    sr_param_names = {p["name"] for p in sr_job["parameters"]}
    assert {"mode", "value_sample_size", "target_n", "suite_name", "value_seed", "pre_registration_digest"} <= sr_param_names
    task_params = sr_job["tasks"][0]["python_wheel_task"]["parameters"]
    assert "--target-n" in task_params and "{{job.parameters.target_n}}" in task_params
    assert "--job-run-id" in task_params and "{{job.run_id}}" in task_params
    assert "--task-run-id" in task_params and "{{task.run_id}}" in task_params
    assert "--export-volume" in task_params
    assert task_params[task_params.index("--export-volume") + 1] == "/Volumes/${var.catalog}/cap_evals/benchmark_sessions"

    draws = [
        {
            "draw_id": "100:1",
            "suite_name": "org-value",
            "seed": "seed-1",
            "eligible_n": 100,
            "eligible_population_digest": "a" * 64,
            "drawn_session_ids": ["s-old"],
            "drawn_at": "2026-12-01T00:00:00Z",
        },
        {
            "draw_id": "200:1",
            "suite_name": "org-value",
            "seed": "seed-2",
            "eligible_n": 120,
            "eligible_population_digest": "b" * 64,
            "drawn_session_ids": ["s-0", "s-1", "s-2", "s-3"],
            "drawn_at": "2026-12-03T00:00:00Z",
        },
    ]

    def _rec(sid: str, rank: int, prompt: str, label: str | None, *, existing_daily: bool = False) -> dict:
        exp = {"offline_testable": {"value": label}} if label is not None else {}
        if existing_daily:
            return {
                "inputs": {
                    "session_id": sid,
                    "reasons": ["tool_hallucination"],
                    "transcript": [{"role": "user", "text": prompt}],
                },
                "expectations": exp,
            }
        return {
            "inputs": {
                "session_id": sid,
                "suite_name": "org-value",
                "sample_seed": "seed-2",
                "sample_rank": rank,
                "reasons": ["value_sample"],
                "transcript": [{"role": "user", "text": prompt}],
            },
            "expectations": exp,
        }

    # 2. Refuses while unlabelled drawn sessions remain, stating the exact remaining count, and writes nothing.
    partial_records = [
        _rec("s-2", 2, "Fix parquet schema evolution in pipeline", "yes"),
        _rec("s-0", 0, "Add retry backoff to gateway client", None),
        _rec("s-3", 3, "Write unit test for delta merge", "no"),
        _rec("s-1", 1, "Refactor warehouse query helper", None),
    ]
    with pytest.raises(ValueError, match="2 of 4 drawn sessions.*still unlabelled"):
        session_review.export_value_draw(
            partial_records, suite_name="org-value", target_n=2, draw_rows=draws, export_dir=tmp_path
        )
    assert not (tmp_path / "value_exports" / "org-value" / "ranked_manifest.json").exists()

    # 3. Traversal suite_name is refused.
    with pytest.raises(ValueError, match="invalid suite_name"):
        session_review.export_value_draw(
            partial_records, suite_name="../escape", target_n=2, draw_rows=draws, export_dir=tmp_path
        )

    # 4. Once all drawn sessions are labelled (including s-0 reused from prior daily review as label_source='existing'),
    #    exports strictly by ascending sample_rank (s-0, s-1 — NOT s-2), flags draw_warning=True (draw_count=2),
    #    propagates eligible_population_digest, and writes ranked_manifest.json to benchmark_sessions.
    complete_records = [
        _rec("s-2", 2, "Fix parquet schema evolution in pipeline", "yes"),
        _rec("s-0", 0, "Add retry backoff to gateway client", "yes", existing_daily=True),
        _rec("s-3", 3, "Write unit test for delta merge", "no"),
        _rec("s-1", 1, "Refactor warehouse query helper", "yes"),
    ]
    out = session_review.export_value_draw(
        complete_records, suite_name="org-value", target_n=2, draw_rows=draws, export_dir=tmp_path
    )
    manifest_file = tmp_path / "value_exports" / "org-value" / "ranked_manifest.json"
    assert manifest_file.is_file()
    written = json.loads(manifest_file.read_text(encoding="utf-8"))
    assert written["suite_name"] == "org-value"
    assert written["seed"] == "seed-2"
    assert written["draw_count"] == 2
    assert written["draw_warning"] is True
    assert written["sample_manifest"]["draw_count"] == 2
    assert written["sample_manifest"]["draw_warning"] is True
    assert written["sample_manifest"]["eligible_population_digest"] == "b" * 64
    assert written["sample_manifest"]["reused_existing_labels"] == 1
    assert [x["session_id"] for x in written["adopted"]] == ["s-0", "s-1"]
    assert [x["label_source"] for x in written["adopted"]] == ["existing", "queued"]
    assert written["sample_manifest"]["adopted_session_ids"] == ["s-0", "s-1"]
    assert out["manifest_path"] == str(manifest_file)


def test_e7_value_sample_requires_explicit_utc_window_and_export_records_window_and_generation_outcomes(tmp_path: Path):
    """Fix 4: value_sample requires explicit --start/--end UTC bounds (refuses rolling --hours), records
    window_start/window_end in sample_manifest, and export_value_draw forwards generation_outcomes so
    E2_fail/proof_fail/gen_fail are recorded and only passed tasks are adopted."""
    import json

    # 1. resolve_sample_window refuses rolling window in value_sample mode, missing pair, naive timestamps, and start >= end.
    with pytest.raises(ValueError, match="explicit --start and --end"):
        session_review.resolve_sample_window(mode="value_sample", hours=72.0)
    with pytest.raises(ValueError, match="provided together"):
        session_review.resolve_sample_window(mode="value_sample", start_raw="2026-12-01T00:00:00Z")
    with pytest.raises(ValueError, match="explicit UTC timezone"):
        session_review.resolve_sample_window(
            mode="value_sample", start_raw="2026-12-01T00:00:00", end_raw="2026-12-04T00:00:00Z"
        )
    with pytest.raises(ValueError, match="strictly before"):
        session_review.resolve_sample_window(
            mode="value_sample", start_raw="2026-12-04T00:00:00Z", end_raw="2026-12-01T00:00:00Z"
        )

    # Valid explicit UTC bounds resolve cleanly and compute exact window_hours.
    from datetime import datetime, timezone

    # `now` pinned: a value-sample window must have settled before the draw (WP0.6), so the clock can't decide this case.
    ws_dt, we_dt, wh = session_review.resolve_sample_window(
        mode="value_sample", start_raw="2026-12-01T00:00:00Z", end_raw="2026-12-04T00:00:00Z",
        now=datetime(2026, 12, 5, tzinfo=timezone.utc),
    )
    assert session_review.format_utc_timestamp(ws_dt) == "2026-12-01T00:00:00Z"
    assert session_review.format_utc_timestamp(we_dt) == "2026-12-04T00:00:00Z"
    assert wh == 72.0

    # Online mode still allows rolling --hours without --start/--end.
    o_start, o_end, o_wh = session_review.resolve_sample_window(mode="online", hours=48.0, settle_minutes=60.0)
    assert o_wh == 48.0 and (o_end - o_start).total_seconds() == 48.0 * 3600.0

    # 2. record() stores window_start/window_end, and export_value_draw propagates them + generation_outcomes into sample_manifest.
    draws = [
        {
            "draw_id": "300:1",
            "suite_name": "org-window",
            "seed": "0123-window-seed",
            "eligible_n": 50,
            "eligible_population_digest": "3" * 64,
            "drawn_session_ids": ["s-0", "s-1", "s-2", "s-3"],
            "drawn_at": "2026-12-04T01:00:00Z",
        }
    ]
    recs = []
    prompts = [
        "Fix parquet schema evolution in pipeline",
        "Add retry backoff to gateway client",
        "Write unit test for delta merge",
        "Refactor warehouse query helper",
    ]
    for rank, (sid, prompt) in enumerate(zip(["s-0", "s-1", "s-2", "s-3"], prompts, strict=True)):
        rec = session_review.record(
            _fake_session(sid),
            ["value_sample"],
            [{"time": "2026-12-02T00:01:00Z", "prompt": prompt, "tool_calls": [], "tool_results": [], "reply": "done"}],
            max_turns=10,
            limit=500,
            sample_seed="0123-window-seed",
            sample_rank=rank,
            suite_name="org-window",
            window_start="2026-12-01T00:00:00Z",
            window_end="2026-12-04T00:00:00Z",
        )
        rec["expectations"] = {"offline_testable": {"value": "yes"}}
        recs.append(rec)

    outcomes_path = tmp_path / "outcomes.json"
    outcomes_path.write_text(
        json.dumps({"s-0": "proof_fail", "s-1": "passed", "s-2": "E2_fail", "s-3": "passed"}),
        encoding="utf-8",
    )
    outcomes = session_review.load_generation_outcomes_file(outcomes_path)
    out = session_review.export_value_draw(
        recs,
        suite_name="org-window",
        target_n=2,
        draw_rows=draws,
        export_dir=tmp_path,
        generation_outcomes=outcomes,
    )
    manifest = out["sample_manifest"]
    assert manifest["window_start"] == "2026-12-01T00:00:00Z"
    assert manifest["window_end"] == "2026-12-04T00:00:00Z"
    assert manifest["generated"] == 4
    assert manifest["proof_fail"] == 1
    assert manifest["E2_fail"] == 1
    assert manifest["adopted"] == 2
    assert manifest["adopted_session_ids"] == ["s-1", "s-3"]

    # Invalid generation_outcomes values and non-plain YAML are refused fail-closed.
    bad_out = tmp_path / "bad_outcomes.json"
    bad_out.write_text(json.dumps({"s-0": "unknown_status"}), encoding="utf-8")
    with pytest.raises(ValueError, match="invalid generation outcome"):
        session_review.load_generation_outcomes_file(bad_out)

    bad_yaml = tmp_path / "bad_outcomes.yaml"
    bad_yaml.write_text("s-0: &a passed\n", encoding="utf-8")
    with pytest.raises(ValueError, match="not plain YAML"):
        session_review.load_generation_outcomes_file(bad_yaml)


def test_e7_enqueue_value_sample_batched_queues_200_sessions_across_150_cap_queues(capsys):
    """WP0.4: a 200-session value draw is fully queued in rank order against a fake 150-item-capped queue
    (both empty and partially filled), spilling past the cap into overflow batch queues without dropping items
    and logging one line per spill."""

    class _ResourceExhausted(Exception):
        error_code = "RESOURCE_EXHAUSTED"

    class _FakeDF:
        def __init__(self, rows: list[dict]):
            self._rows = rows

        def iterrows(self):
            yield from enumerate(self._rows)

    class _FakeDataset:
        dataset_id = "ds-1"

        def __init__(self) -> None:
            self._rows: list[dict] = []

        def merge_records(self, records: list[dict]):
            for idx, r in enumerate(records):
                self._rows.append({"dataset_record_id": f"rec-{idx:03d}", "inputs": r["inputs"]})
            return self

        def to_df(self):
            return _FakeDF(self._rows)

    class _FakeCappedRQ:
        def __init__(self, cap: int = 150, prefilled: dict[str, int] | None = None) -> None:
            self.cap = cap
            self.queues: dict[str, list[str]] = {}
            self.prefilled = dict(prefilled or {})

        def queue_for(self, _exp_id: str, _reviewers: list[str], *, name: str, questions) -> str:
            qid = f"qid-{name}"
            if qid not in self.queues:
                self.queues[qid] = [f"pre-{i}" for i in range(self.prefilled.get(name, 0))]
            return qid

        def add_review_queue_items(self, _exp_id: str, queue_id: str, *, dataset_id: str, dataset_record_ids: list[str]):
            cur = self.queues[queue_id]
            if len(cur) + len(dataset_record_ids) > self.cap:
                cause = _ResourceExhausted(f"Queue {queue_id} at cap {self.cap}")
                raise TimeoutError("429 RESOURCE_EXHAUSTED") from cause
            cur.extend(dataset_record_ids)
            return list(dataset_record_ids)

    recs = [
        {"inputs": {"session_id": f"s-{i:03d}", "sample_rank": i, "reasons": ["value_sample"]}}
        for i in range(200)
    ]
    wanted = {f"s-{i:03d}" for i in range(200)}

    # Case 1: empty 150-cap queue -> all 200 queued in rank order across session-review (150) + session-review-batch-2 (50).
    rq1 = _FakeCappedRQ(cap=150)
    added1, total1, used1 = session_review.enqueue_value_sample_batched(
        _FakeDataset(), recs, wanted, "exp-1", ["rev@example.invalid"], rq=rq1, queue_for_fn=rq1.queue_for
    )
    assert added1 == 200 and total1 == 200
    assert [name for name, _, _ in used1] == ["session-review", "session-review-batch-2"]
    queued1 = rq1.queues["qid-session-review"] + rq1.queues["qid-session-review-batch-2"]
    assert queued1 == [f"rec-{i:03d}" for i in range(200)]

    # Case 2: session-review already holds 70 items -> packs remaining 80 slots and spills 120 to session-review-batch-2.
    rq2 = _FakeCappedRQ(cap=150, prefilled={"session-review": 70})
    added2, total2, used2 = session_review.enqueue_value_sample_batched(
        _FakeDataset(), recs, wanted, "exp-1", ["rev@example.invalid"], rq=rq2, queue_for_fn=rq2.queue_for
    )
    assert added2 == 200 and total2 == 200
    assert [name for name, _, _ in used2] == ["session-review", "session-review-batch-2"]
    assert len(rq2.queues["qid-session-review"]) == 150
    assert len(rq2.queues["qid-session-review-batch-2"]) == 120
    new_items2 = rq2.queues["qid-session-review"][70:] + rq2.queues["qid-session-review-batch-2"]
    assert new_items2 == [f"rec-{i:03d}" for i in range(200)]

    spill_out = capsys.readouterr().out
    assert "queue spill -> session-review-batch-2" in spill_out
    assert "chunk_size=" in spill_out
    assert "RESOURCE_EXHAUSTED" in spill_out


def test_e7_jobs_yml_wires_start_end_and_generation_outcomes_with_empty_online_fallback():
    """B1 fix: cap_session_review in bundles/evals/resources/jobs.yml declares start, end, and
    generation_outcomes (default ''), passes --start/--end/--generation-outcomes to the review task,
    and empty parameter values keep mode=online's rolling --hours fallback working."""
    jobs_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    sr_job = jobs_doc["resources"]["jobs"]["cap_session_review"]
    params_by_name = {p["name"]: p["default"] for p in sr_job["parameters"]}
    for pname in ("start", "end", "generation_outcomes"):
        assert pname in params_by_name, f"missing job parameter {pname!r} on cap_session_review"
        assert params_by_name[pname] == "", f"expected empty default for {pname!r}, got {params_by_name[pname]!r}"

    task_params = sr_job["tasks"][0]["python_wheel_task"]["parameters"]
    for flag, placeholder in (
        ("--start", "{{job.parameters.start}}"),
        ("--end", "{{job.parameters.end}}"),
        ("--generation-outcomes", "{{job.parameters.generation_outcomes}}"),
    ):
        assert flag in task_params, f"missing {flag} in cap_session_review task parameters"
        assert task_params[task_params.index(flag) + 1] == placeholder

    # Empty defaults keep mode=online rolling --hours working cleanly while value_sample refuses empty start/end.
    start_dt, end_dt, window_hours = session_review.resolve_sample_window(
        mode="online",
        start_raw=params_by_name["start"],
        end_raw=params_by_name["end"],
        hours=float(params_by_name["hours"]),
    )
    assert window_hours == 72.0 and (end_dt - start_dt).total_seconds() == 72.0 * 3600.0
    with pytest.raises(ValueError, match="explicit --start and --end"):
        session_review.resolve_sample_window(
            mode="value_sample",
            start_raw=params_by_name["start"],
            end_raw=params_by_name["end"],
            hours=float(params_by_name["hours"]),
        )



def test_wp38_offline_testable_rules_apply_stricter_no_only_and_human_overrides():
    """WP3.8-lite: all 4 objective offline_testable rules emit 'no' with rule:<id> (never auto-'yes'),
    a human answer strictly overrides any rule:*, and sample_manifest records answered_by_counts + rule_no_breakdown."""
    from datetime import datetime, timezone

    t0 = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
    clean_turns = [{"time": t0, "prompt": "Fix the CSV parser edge case", "tool_calls": [], "tool_results": [], "reply": "done"}]
    empty_turns = [{"time": t0, "prompt": "   ", "tool_calls": [], "tool_results": [], "reply": "ok"}]
    base_sess = {
        "client_session_id": "s-clean",
        "coding_agent": "claude-code",
        "requester": "dev@example.com",
        "started_at": t0,
        "last_request_at": t0,
        "truncated_requests": 0,
        "mcp_calls": 0,
        "touched_credentials": False,
        "sensitive_calls": 0,
    }

    # Clean session -> None (NEVER auto-'yes')
    assert session_review.first_answer_offline_testable(base_sess, clean_turns, now=t0) is None

    # All 4 objective rules emit 'no' with exact rule:* provenance
    r_trunc = session_review.first_answer_offline_testable({**base_sess, "truncated_requests": 1}, clean_turns, now=t0)
    assert r_trunc is not None and r_trunc["value"] == "no" and r_trunc["answered_by"] == "rule:truncated_transcript"

    r_empty = session_review.first_answer_offline_testable(base_sess, empty_turns, now=t0)
    assert r_empty is not None and r_empty["value"] == "no" and r_empty["answered_by"] == "rule:empty_prompt"

    r_mcp = session_review.first_answer_offline_testable({**base_sess, "mcp_calls": 2}, clean_turns, now=t0)
    assert r_mcp is not None and r_mcp["value"] == "no" and r_mcp["answered_by"] == "rule:mcp_live_service"

    r_cred = session_review.first_answer_offline_testable({**base_sess, "sensitive_calls": 1}, clean_turns, now=t0)
    assert r_cred is not None and r_cred["value"] == "no" and r_cred["answered_by"] == "rule:touched_credentials"

    # Human override strictly beats rule:*
    existing_human = {"offline_testable": {"value": "yes", "answered_by": "human:alice@example.com"}}
    merged = session_review.merge_expectations_with_precedence(existing_human, {"offline_testable": r_mcp})
    assert merged["offline_testable"]["value"] == "yes"
    assert merged["offline_testable"]["answered_by"] == "human:alice@example.com"

    # Manifest records rule_no_breakdown and answered_by_counts
    draws = [{
        "draw_id": "d-wp38-1", "suite_name": "org-val", "seed": "seed-wp38", "eligible_n": 20,
        "eligible_population_digest": "a" * 64, "drawn_at": "2026-12-04T12:00:00Z",
        "drawn_session_ids": ["s0", "s1", "s2", "s3"],
    }]
    recs = [
        {"inputs": {"session_id": "s0", "suite_name": "org-val", "sample_seed": "seed-wp38", "sample_rank": 0,
                    "reasons": ["value_sample"], "transcript": [{"prompt": "Fix parser bug alpha"}]},
         "expectations": {"offline_testable": {"value": "yes", "answered_by": "human:alice@example.com"}}},
        {"inputs": {"session_id": "s1", "suite_name": "org-val", "sample_seed": "seed-wp38", "sample_rank": 1,
                    "reasons": ["value_sample"], "label_source": "rule", "transcript": [{"prompt": "Query live MCP"}]},
         "expectations": {"offline_testable": r_mcp}},
        {"inputs": {"session_id": "s2", "suite_name": "org-val", "sample_seed": "seed-wp38", "sample_rank": 2,
                    "reasons": ["value_sample"], "label_source": "rule", "transcript": [{"prompt": "Read creds"}]},
         "expectations": {"offline_testable": r_cred}},
        {"inputs": {"session_id": "s3", "suite_name": "org-val", "sample_seed": "seed-wp38", "sample_rank": 3,
                    "reasons": ["value_sample"], "transcript": [{"prompt": "Refactor helper beta"}]},
         "expectations": {"offline_testable": {"value": "yes"}}},  # legacy missing answered_by -> human:ui
    ]
    out = session_review.export_value_draw(recs, suite_name="org-val", target_n=2, draw_rows=draws, now=t0)
    m = out["sample_manifest"]
    assert m["answered_by_counts"] == {"human": 2, "rule": 2, "unreviewed_expired": 0}
    assert m["rule_no_breakdown"] == {"rule:mcp_live_service": 1, "rule:touched_credentials": 1}
    assert m["expired_rate"] == 0.0
    assert m["adopted_session_ids"] == ["s0", "s3"]


def test_wp38_value_export_refuses_non_human_yes_and_handles_expiry_without_bias():
    """WP3.8-lite: non-human 'yes' (rule/expiry/judge) is refused; unanswered sessions NEVER expire to 'no';
    expired_rate <= 5% exports with warning; expired_rate > 5% refuses unless allow_diagnostic_export=True."""
    from datetime import datetime, timedelta, timezone

    queued = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)
    now_expired = queued + timedelta(days=8)
    now_pending = queued + timedelta(days=2)

    # 1. Non-human 'yes' refused (fail closed)
    for bad_ab in ("rule:auto_yes", "expiry_default", "judge:jev@v1"):
        draws_1 = [{
            "draw_id": "d-bad-yes", "suite_name": "org-val", "seed": "s1", "eligible_n": 10,
            "eligible_population_digest": "b" * 64, "drawn_at": queued.isoformat(),
            "drawn_session_ids": ["s0"],
        }]
        bad_recs = [{
            "inputs": {"session_id": "s0", "suite_name": "org-val", "sample_seed": "s1", "sample_rank": 0,
                       "reasons": ["value_sample"], "queued_at": queued.isoformat(), "transcript": [{"prompt": "Fix bug"}]},
            "expectations": {"offline_testable": {"value": "yes", "answered_by": bad_ab}},
        }]
        with pytest.raises(ValueError, match="requires a human answer"):
            session_review.export_value_draw(bad_recs, suite_name="org-val", target_n=1, draw_rows=draws_1, now=now_pending)

    # 2. 1 of 20 unanswered (5.0% <= 5% cap): pending at day 2 refuses, expired at day 8 succeeds with warning & NEVER folded into 'no'
    ids_20 = [f"s{i:02d}" for i in range(20)]
    draws_20 = [{
        "draw_id": "d-20", "suite_name": "org-val", "seed": "s20", "eligible_n": 100,
        "eligible_population_digest": "c" * 64, "drawn_at": queued.isoformat(),
        "drawn_session_ids": ids_20,
    }]
    recs_20 = [
        {
            "inputs": {"session_id": sid, "suite_name": "org-val", "sample_seed": "s20", "sample_rank": idx,
                       "reasons": ["value_sample"], "queued_at": queued.isoformat(),
                       "transcript": [{"prompt": f"Distinct coding task number {idx} with unique token {sid}"}]},
            "expectations": (
                {} if idx == 19 else {"offline_testable": {"value": "yes" if idx < 10 else "no", "answered_by": "human:rev"}}
            ),
        }
        for idx, sid in enumerate(ids_20)
    ]
    with pytest.raises(ValueError, match="1 of 20 drawn sessions.*still unlabelled"):
        session_review.export_value_draw(recs_20, suite_name="org-val", target_n=5, draw_rows=draws_20, now=now_pending)

    ok_exp = session_review.export_value_draw(recs_20, suite_name="org-val", target_n=5, draw_rows=draws_20, now=now_expired)
    m_ok = ok_exp["sample_manifest"]
    assert m_ok["unreviewed_expired"] == 1
    assert m_ok["no"] == 9  # NEVER folded into 'no'!
    assert m_ok["expired_rate"] == 0.05
    assert m_ok["answered_by_counts"] == {"human": 19, "rule": 0, "unreviewed_expired": 1}
    assert "never defaulted to no" in m_ok["value_claim_warning"]
    assert ok_exp["diagnostic_only"] is False

    # 3. 2 of 20 unanswered (10% > 5% cap): refuses value export; allow_diagnostic_export marks diagnostic_only=True
    recs_20_high = [*recs_20[:-2], {**recs_20[-2], "expectations": {}}, recs_20[-1]]
    with pytest.raises(ValueError, match="expired >7d.*10.0% > 5% cap"):
        session_review.export_value_draw(recs_20_high, suite_name="org-val", target_n=5, draw_rows=draws_20, now=now_expired)

    diag_exp = session_review.export_value_draw(
        recs_20_high, suite_name="org-val", target_n=5, draw_rows=draws_20, now=now_expired, allow_diagnostic_export=True
    )
    assert diag_exp["diagnostic_only"] is True
    assert diag_exp["sample_manifest"]["diagnostic_only"] is True
    assert diag_exp["sample_manifest"]["unreviewed_expired"] == 2
    assert diag_exp["sample_manifest"]["no"] == 8  # NEVER folded into 'no'


def test_wp38_session_issue_rules_and_safe_expiry_defaults_for_outcome_and_issue():
    """WP3.8-lite: objective session_issue pre-tags (never 'none' or 'wrong_or_unsafe_change'),
    human overrides rule, and 7d expiry maps unanswered session_outcome/session_issue to 'unreviewed' (never 'not_done'/'none')."""
    from datetime import datetime, timedelta, timezone

    t0 = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)
    now_exp = t0 + timedelta(days=8)

    r_cred = session_review.first_answer_session_issue({"touched_credentials": True, "looped": True}, now=t0)
    assert r_cred["value"] == "policy_concern" and r_cred["answered_by"] == "rule:touched_credentials"

    r_loop = session_review.first_answer_session_issue({"touched_credentials": False, "looped": True}, now=t0)
    assert r_loop["value"] == "stuck_or_looping" and r_loop["answered_by"] == "rule:looped"

    r_tool = session_review.first_answer_session_issue({"tool_results": 10, "tool_errors": 4}, now=t0)
    assert r_tool["value"] == "tool_or_access_problem" and r_tool["answered_by"] == "rule:tool_denials_or_errors"

    # Unflagged clean session -> None (never auto-'none' or 'wrong_or_unsafe_change')
    assert session_review.first_answer_session_issue({"tool_results": 10, "tool_errors": 0}) is None

    records = [
        # Unanswered expired session -> outcome=unreviewed, issue=unreviewed (NEVER not_done or none)
        {"inputs": {"session_id": "s-exp", "queued_at": t0.isoformat(), "reasons": ["sampled"]}, "expectations": {}},
        # Rule-tagged expired session -> outcome=unreviewed, issue keeps rule:* (counted as rule_unconfirmed)
        {"inputs": {"session_id": "s-rule", "queued_at": t0.isoformat(), "reasons": ["looped"]},
         "expectations": {"session_issue": r_loop}},
        # Human-answered session -> human overrides both
        {"inputs": {"session_id": "s-human", "queued_at": t0.isoformat(), "reasons": ["looped"]},
         "expectations": {
             "session_outcome": {"value": "done", "answered_by": "human:alice"},
             "session_issue": {"value": "none", "answered_by": "human:alice"},
         }},
    ]
    audit = session_review.classify_session_review_answers(records, now=now_exp, expiry_days=7)
    out_q = audit["by_question"]["session_outcome"]
    iss_q = audit["by_question"]["session_issue"]

    assert out_q["by_answered_by"]["human"] == 1
    assert out_q["by_answered_by"]["expiry_default"] == 2
    assert out_q["by_value"] == {"unreviewed": 2, "done": 1}
    assert "not_done" not in out_q["by_value"]

    assert iss_q["by_answered_by"]["human"] == 1
    assert iss_q["by_answered_by"]["rule"] == 1
    assert iss_q["by_answered_by"]["expiry_default"] == 1
    assert iss_q["rule_unconfirmed"] == 1
    assert iss_q["by_value"] == {"unreviewed": 1, "stuck_or_looping": 1, "none": 1}
    assert iss_q["by_rule"] == {"rule:looped": 1}


def _is_valid_automated_answered_by(val: str) -> bool:
    s = str(val or "").strip()
    return s == "expiry_default" or s.startswith("rule:") or s.startswith("judge:")


def _ast_check_automated_expectation_writers(source: str, filename: str, module_consts: dict[str, str]) -> list[str]:
    """AST guard (WP3.8-lite M17 residual): flag any automated kit code writing an integrity_review / session_review
    expectation without an explicit `rule:`, `expiry_default`, or `judge:` `answered_by` stamp."""
    import ast

    review_questions = {"integrity_verdict", "offline_testable", "session_outcome", "session_issue", "faithfulness_verdict"}
    tree = ast.parse(source, filename=filename)
    problems: list[str] = []

    def _resolve_str(node: ast.AST | None) -> str | None:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value
        if isinstance(node, ast.Name) and node.id in module_consts:
            return module_consts[node.id]
        if isinstance(node, ast.JoinedStr):
            # e.g. f"judge:{name}@{ver}" or f"rule:{rid}" -> check static prefix
            if node.values and isinstance(node.values[0], ast.Constant) and isinstance(node.values[0].value, str):
                return node.values[0].value
        return None

    def _check_expectation_dict(d: ast.Dict, context: str) -> None:
        keys = {
            k.value: v
            for k, v in zip(d.keys, d.values, strict=True)
            if isinstance(k, ast.Constant) and isinstance(k.value, str)
        }
        if "value" not in keys:
            return
        if "answered_by" not in keys:
            problems.append(f"{filename}:{d.lineno}: {context} writes expectation 'value' without 'answered_by'")
            return
        resolved = _resolve_str(keys["answered_by"])
        if resolved is None or not _is_valid_automated_answered_by(resolved):
            problems.append(
                f"{filename}:{d.lineno}: {context} sets non-automated/unknown answered_by={resolved!r} "
                "(expected rule:*, expiry_default, or judge:*)"
            )

    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef):
            fn_lower = node.name.lower()
            is_writer_fn = any(tok in fn_lower for tok in ("first_answer", "judge", "auto_answer", "write_expectation"))
            for sub in ast.walk(node):
                if isinstance(sub, ast.Dict):
                    if is_writer_fn:
                        _check_expectation_dict(sub, f"{node.name}()")
                    # Any literal mapping a review question key directly to a dict literal
                    for k, v in zip(sub.keys, sub.values, strict=True):
                        if isinstance(k, ast.Constant) and k.value in review_questions and isinstance(v, ast.Dict):
                            _check_expectation_dict(v, f"{node.name}()[{k.value!r}]")
                        if isinstance(k, ast.Constant) and k.value == "expectations" and isinstance(v, ast.Dict):
                            for ek, ev in zip(v.keys, v.values, strict=True):
                                if isinstance(ev, ast.Dict):
                                    ek_name = ek.value if isinstance(ek, ast.Constant) else "<expr>"
                                    _check_expectation_dict(ev, f"{node.name}()['expectations'][{ek_name!r}]")
        elif isinstance(node, ast.Assign):
            for tgt in node.targets:
                if (
                    isinstance(tgt, ast.Subscript)
                    and isinstance(tgt.slice, ast.Constant)
                    and tgt.slice.value in review_questions
                    and isinstance(node.value, ast.Dict)
                ):
                    _check_expectation_dict(node.value, f"assign[{tgt.slice.value!r}]")
    return problems


def test_wp38_every_kit_expectation_writer_stamps_non_human_answered_by():
    """WP3.8-lite M17 residual guard: every kit code path that writes an integrity_review or session_review
    expectation (`review.py`, `session_review.py`, `session_intake.py`, and any future judge writer under
    `evals/harbor/`) MUST stamp `answered_by` with `rule:`, `expiry_default`, or `judge:` so only the
    Databricks Review UI (human) can produce a missing `answered_by`."""
    import ast
    from datetime import datetime, timezone
    from types import SimpleNamespace

    from cap_harbor import review as integrity_review

    # 1. Self-check the AST guard against synthetic buggy and valid automated writers (proves guard fails closed).
    bad_missing = 'def write_judge():\n    return {"expectations": {"integrity_verdict": {"value": "not_hack"}}}\n'
    assert _ast_check_automated_expectation_writers(bad_missing, "fake.py", {})
    bad_human = 'def judge_answer():\n    return {"value": "not_hack", "answered_by": "human:bot"}\n'
    assert _ast_check_automated_expectation_writers(bad_human, "fake.py", {})
    good_judge = 'def judge_answer(name, ver):\n    return {"value": "no", "answered_by": f"judge:{name}@{ver}"}\n'
    assert _ast_check_automated_expectation_writers(good_judge, "fake.py", {}) == []
    good_expiry = 'def auto_answer():\n    return {"value": "unreviewed", "answered_by": "expiry_default"}\n'
    assert _ast_check_automated_expectation_writers(good_expiry, "fake.py", {}) == []

    # 2. Walk EVERY Python source file under evals/harbor/ (excluding tests/ and tasks/).
    harbor_root = Path(session_review.__file__).resolve().parent.parent
    checked_files: list[str] = []
    all_problems: list[str] = []
    for py_path in sorted(harbor_root.rglob("*.py")):
        rel = py_path.relative_to(harbor_root)
        if rel.parts[0] in ("tests", "tasks", "task-template"):
            continue
        src = py_path.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(rel))
        consts: dict[str, str] = {}
        for stmt in tree.body:
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                if isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
                    consts[stmt.targets[0].id] = stmt.value.value
        checked_files.append(rel.as_posix())
        all_problems.extend(_ast_check_automated_expectation_writers(src, rel.as_posix(), consts))

    assert "cap_harbor/review.py" in checked_files
    assert "cap_harbor/session_review.py" in checked_files
    assert "cap_harbor/session_intake.py" in checked_files
    assert "gate.py" in checked_files
    assert all_problems == [], f"Automated expectation writer(s) missing valid answered_by prefix: {all_problems}"

    # 3. Runtime check over every live expectation-producing function in review.py & session_review.py.
    t0 = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
    for verdict in ("hack", "suspicious"):
        row = SimpleNamespace(
            trial_name="t1", task_name="k1", harness="claude-code", run_id="job-1", trial_id="tid-1",
            verdict=verdict, rules_version="rv1", scanned_at=t0, findings="[]",
        )
        rec = integrity_review.record(row, None, queued_at=t0)
        for q, entry in (rec.get("expectations") or {}).items():
            assert _is_valid_automated_answered_by(entry.get("answered_by", "")), (q, entry)

    clean_turns = [{"time": t0, "prompt": "Fix parser bug", "tool_calls": [], "tool_results": [], "reply": "ok"}]
    base_sess = {
        "client_session_id": "s1", "coding_agent": "claude-code", "requester": "dev@example.com",
        "started_at": t0, "last_request_at": t0, "truncated_requests": 0, "mcp_calls": 0,
        "touched_credentials": False, "sensitive_calls": 0, "looped": False,
        "tool_denials": 0, "tool_hallucinations": 0, "tool_results": 0, "tool_errors": 0,
    }
    offline_cases = [
        ({**base_sess, "truncated_requests": 1}, clean_turns),
        (base_sess, []),
        ({**base_sess, "mcp_calls": 1}, clean_turns),
        ({**base_sess, "touched_credentials": True}, clean_turns),
    ]
    for sess_case, turns_case in offline_cases:
        ans = session_review.first_answer_offline_testable(sess_case, turns_case, now=t0)
        assert ans is not None and _is_valid_automated_answered_by(ans.get("answered_by", "")), ans

    issue_cases = [
        {**base_sess, "touched_credentials": True},
        {**base_sess, "looped": True},
        {**base_sess, "tool_denials": 1},
        {**base_sess, "tool_results": 10, "tool_errors": 4},
    ]
    for sess_case in issue_cases:
        ans = session_review.first_answer_session_issue(sess_case, now=t0)
        assert ans is not None and _is_valid_automated_answered_by(ans.get("answered_by", "")), ans


# Blocker 5a: the generation outcome of each attempt is recorded in its example's folder, and the value export reads it back.


def _outcome_example(volume: Path, example_id: str, session_id: str) -> None:
    traj = session_intake.convert_agent_turns([{"time": "2026-12-03T00:01:00Z", "prompt": "Fix it", "reply": "Done."}])
    session_intake.save_example(volume, example_id, traj, source_kind="session_review", label="good", source_session_id=session_id)


def _record_outcome(volume: Path, example_id: str, *, gen_id: str, status: str, outcome: str, created: str) -> None:
    session_intake.record_generation_outcome(
        volume, example_id, primary_example_id=example_id, gen_id=gen_id, task_slug="fix-it", status=status,
        outcome=outcome, created_at=created,
    )


def test_generation_outcomes_recorded_per_example_feed_the_value_export(tmp_path: Path):
    """Two examples of one session: a pass on either makes the session `passed`. Otherwise the latest attempt decides. A session with no
    attempt is absent, so the export doesn't count it as generated."""
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    for eid, sid in (("ex-a", "s1"), ("ex-b", "s1"), ("ex-c", "s2"), ("ex-d", "s3")):
        _outcome_example(vol, eid, sid)
    _record_outcome(vol, "ex-a", gen_id="gen-1", status="failed_proof", outcome="proof_fail", created="2026-12-05T01:00:00+00:00")
    _record_outcome(vol, "ex-b", gen_id="gen-1", status="passed", outcome="passed", created="2026-12-05T02:00:00+00:00")
    _record_outcome(vol, "ex-c", gen_id="gen-1", status="failed_generation", outcome="gen_fail", created="2026-12-05T01:00:00+00:00")
    _record_outcome(vol, "ex-c", gen_id="gen-2", status="rejected_integrity", outcome="E2_fail", created="2026-12-05T03:00:00+00:00")

    assert session_intake.load_generation_outcomes(vol, ["s1", "s2", "s3", "s9"]) == {"s1": "passed", "s2": "E2_fail"}
    assert session_intake.load_generation_outcomes(tmp_path / "missing", ["s1"]) == {}


def test_record_generation_outcome_refuses_an_overwrite_and_an_unknown_outcome(tmp_path: Path):
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    _outcome_example(vol, "ex-a", "s1")
    _record_outcome(vol, "ex-a", gen_id="gen-1", status="passed", outcome="passed", created="2026-12-05T01:00:00+00:00")
    with pytest.raises(FileExistsError):
        _record_outcome(vol, "ex-a", gen_id="gen-1", status="passed", outcome="passed", created="2026-12-05T01:00:00+00:00")
    with pytest.raises(ValueError, match="invalid generation outcome"):
        _record_outcome(vol, "ex-a", gen_id="gen-2", status="passed", outcome="maybe", created="2026-12-05T01:00:00+00:00")


def test_load_generation_outcomes_fails_closed_on_an_unknown_outcome_or_a_linked_file(tmp_path: Path):
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    _outcome_example(vol, "ex-a", "s1")
    folder = vol / "ex-a" / "generation_outcomes"
    folder.mkdir()
    bad = folder / "ex-a.gen-1.json"
    bad.write_text(json.dumps({"outcome": "great", "created_at": "2026-12-05T01:00:00+00:00"}), encoding="utf-8")
    with pytest.raises(ValueError, match="invalid generation outcome"):
        session_intake.load_generation_outcomes(vol, ["s1"])
    bad.unlink()
    target = tmp_path / "elsewhere.json"
    target.write_text(json.dumps({"outcome": "passed", "created_at": "2026-12-05T01:00:00+00:00"}), encoding="utf-8")
    bad.symlink_to(target)
    with pytest.raises(ValueError, match="regular non-symlink"):
        session_intake.load_generation_outcomes(vol, ["s1"])


def test_value_export_takes_an_explicit_outcomes_file_before_the_volume(tmp_path: Path):
    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    _outcome_example(vol, "ex-a", "s1")
    _record_outcome(vol, "ex-a", gen_id="gen-1", status="passed", outcome="passed", created="2026-12-05T01:00:00+00:00")
    draw_rows = [{"suite_name": "org-value", "drawn_session_ids": ["s1"]}]
    assert session_review.export_generation_outcomes("", export_volume=str(vol), draw_rows=draw_rows, suite_name="org-value") == {"s1": "passed"}

    explicit = tmp_path / "outcomes.json"
    explicit.write_text(json.dumps({"s1": "E2_fail"}), encoding="utf-8")
    assert session_review.export_generation_outcomes(
        str(explicit), export_volume=str(vol), draw_rows=draw_rows, suite_name="org-value",
    ) == {"s1": "E2_fail"}
    assert session_review.export_generation_outcomes("", export_volume="", draw_rows=draw_rows, suite_name="org-value") is None


def test_value_export_counts_the_volume_outcomes_as_generated_and_adopts_only_passes():
    records = [
        _review_rec("s-rank-0", 0, "yes", "Fix the CSV parser escaping bug when quotes appear in middle of field"),
        _review_rec("s-rank-1", 1, "yes", "Add sliding window rate limiter to middleware handler"),
        _review_rec("s-rank-2", 2, "yes", "Implement SQLite connection pool retry with backoff"),
    ]
    draws = [{
        "draw_id": "10:1", "suite_name": "org-value", "seed": "seed-2026-12-03", "eligible_n": 95,
        "eligible_population_digest": "1" * 64, "drawn_at": "2026-12-03T00:00:00Z",
    }]
    outcomes = {"s-rank-0": "E2_fail", "s-rank-1": "passed", "s-rank-2": "passed"}
    exported = session_intake.export_value_sample(records, suite_name="org-value", target_n=1, draw_rows=draws, generation_outcomes=outcomes)
    manifest = exported["sample_manifest"]
    assert (manifest["generated"], manifest["E2_fail"], manifest["adopted"]) == (3, 1, 1)
    assert manifest["adopted_session_ids"] == ["s-rank-1"]
    assert "generation_outcomes_status" not in manifest


def test_value_export_with_no_generation_outcomes_reads_no_outcomes_yet_not_zero():
    records = [_review_rec("s-rank-0", 0, "yes", "Fix the CSV parser escaping bug when quotes appear in middle of field")]
    draws = [{
        "draw_id": "10:1", "suite_name": "org-value", "seed": "seed-2026-12-03", "eligible_n": 95,
        "eligible_population_digest": "1" * 64, "drawn_at": "2026-12-03T00:00:00Z",
    }]
    empty = session_intake.export_value_sample(records, suite_name="org-value", target_n=1, draw_rows=draws, generation_outcomes={})
    assert empty["sample_manifest"]["generation_outcomes_status"] == "No outcomes yet"
    assert empty["sample_manifest"]["adopted_session_ids"] == []
    no_volume = session_intake.export_value_sample(records, suite_name="org-value", target_n=1, draw_rows=draws)
    assert "generation_outcomes_status" not in no_volume["sample_manifest"]


def test_regate_recipe_repairs_the_gate_with_the_job_parameters_it_reads():
    """The gate task reads baseline_run_ids, change_ref and attempts (bundles/evals/resources/jobs.yml). A repair without job_parameters
    resets them to the job's defaults, so the recipe must pass them."""
    lines = (REPO / ".agents" / "skills" / "kit-admin" / "evals-reference.md").read_text(encoding="utf-8").splitlines()
    repairs = [line for line in lines if "jobs repair-run" in line]
    assert repairs, "the re-check recipe lost its repair-run example"
    for line in repairs:
        assert "job_parameters" in line, line
        for name in ("baseline_run_ids", "change_ref", "attempts"):
            assert f'"{name}"' in line, f"{name} missing from the repair example: {line}"


def test_value_suite_quickstart_and_skill_need_no_local_python_or_hand_typed_files():
    """The value suite runs on Jobs and the app: no local `plan_suite`/`adopt_benchmark` CLI, no hand-typed counts or outcomes file."""
    quickstart = (REPO / "docs" / "quickstart.md").read_text(encoding="utf-8")
    section = quickstart.split("### Optional: build a value suite from your own sessions", 1)[1].split("## 7.", 1)[0]
    skill = (REPO / ".agents" / "skills" / "kit-admin" / "evals.md").read_text(encoding="utf-8")
    value_steps = skill.split("- **Value suite from a uniform random sample", 1)[1].split("- **From a public dataset:**", 1)[0]
    for text in (section, value_steps):
        for banned in ("python3 -m cap_harbor", "--calibration-counts", "counts.json", "generation_outcomes.json", "[PY]", "[HAND]"):
            assert banned not in text, f"value-suite docs still have {banned!r}"
def test_wp06_export_manifest_carries_the_draws_digest_and_its_window_for_adopt_to_check():
    """WP0.6: the manifest takes the latest draw row's pre_registration_digest and window, so adopt can tie the plan record to the draw."""
    records = [_review_rec("s-a", 0, "yes", "Fix the parser bug in the tokenizer module today")]
    draws = [{
        "draw_id": "10:1", "suite_name": "org-value", "seed": "seed-wp06", "eligible_n": 9,
        "eligible_population_digest": "3" * 64, "drawn_at": "2026-12-01T00:00:00Z",
        "pre_registration_digest": "a" * 64, "window_start": "2026-12-01T00:00:00Z", "window_end": "2026-12-02T00:00:00Z",
    }]
    res = session_intake.export_value_sample(records, suite_name="org-value", target_n=1, draw_rows=draws)
    manifest = res["sample_manifest"]
    assert manifest["pre_registration_digest"] == "a" * 64
    assert manifest["window_start"] == "2026-12-01T00:00:00Z" and manifest["window_end"] == "2026-12-02T00:00:00Z"
    # A draw row without a digest (an older draw) leaves the key out rather than writing an empty one.
    no_digest = [{k: v for k, v in draws[0].items() if k != "pre_registration_digest"}]
    assert "pre_registration_digest" not in session_intake.export_value_sample(
        records, suite_name="org-value", target_n=1, draw_rows=no_digest
    )["sample_manifest"]
