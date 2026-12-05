"""E7 (Value-Suite Builder): pinning tests for uniform random session sampling (ignoring flags),
append-only value_sample_draws logging & TF schema parity, rank-order adoption (never first-to-finish),
one-task-per-session & near-duplicate drop, full attrition manifest, planner margin, and gate.load_profile."""

from __future__ import annotations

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
    ws_dt, we_dt, wh = session_review.resolve_sample_window(
        mode="value_sample", start_raw="2026-12-01T00:00:00Z", end_raw="2026-12-04T00:00:00Z"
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

